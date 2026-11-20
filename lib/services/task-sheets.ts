/**
 * Task-sheet use cases — la importación de Google Sheets vive dentro de
 * Tareas. Una tarea con sheet_url es una "planilla": el server baja el CSV
 * público, parsea cada fila, traduce el usuario de la planilla (ej:
 * ext_cardedua) al miembro y agrega conteos diarios por resultado.
 *
 * Reglas de conteo (fieles a las planillas del cliente):
 * - Una fila cuenta cuando el estado es 'done' (M6) o 'Completed' (1688).
 * - La fecha es la columna FECHA (ISO, con fallback dd/mm/aaaa y SEARCH_DATE)
 *   o TIM_DAY en el formato 1688 (tageo de productos).
 * - Las columnas se leen case-insensitive con varios alias (USER/USER_ID,
 *   TASK_STATUS/STATUS, DETAIL) porque los formatos del cliente son fijos.
 * - FINAL_RESULT se clasifica por coincidencia: hard_match / soft_match /
 *   not_found / other. "Omitted_Hard_Match" NO cuenta: es un duplicado del
 *   mismo producto en otro site que la plataforma saltó porque el primero ya
 *   dio hard match (el hard match se cuenta una sola vez, en la fila real).
 *   Excepción M6 (isPerSiteCounting, título "M6"): cada site del mismo
 *   producto cuenta independiente; omitted sigue sin contar pero no bloquea
 *   al otro site.
 * - Modos con mapa por tarea: clásico (1 resultado + gate de estado),
 *   multi-site independiente (N resultados, cada columna cuenta aparte, sin
 *   gate) y COMBINAR (combineResults: cada fila cuenta UNA vez con el valor
 *   compuesto crudo de todas las columnas — join "+" lowercase, ej.
 *   "match+not_found" — + gate de estado clásico).
 * - Los usuarios sin miembro mapeado se cuentan como "sin mapear" (no se
 *   pierden: aparecen en el resumen del sync).
 * - Los conteos se hacen UPSERT absoluto por (tarea, miembro, fecha,
 *   resultado): el histórico de fechas que dejan de estar en la hoja se
 *   conserva.
 */
import { parse } from "csv-parse/sync"
import { cache } from "react"
import { createHash } from "node:crypto"

import type { SheetResult, TaskDayStat, TaskGapDetail, TaskGoal, TaskSheetMember, TaskSheetRow, TaskSheetRowSpan, Task, TaskWindow, UserRole } from "@/lib/domain"
import { calcIntensity, SHEET_RESULTS } from "@/lib/domain/sheet"
import type { ExternalWorkInterval } from "@/lib/domain/seguimiento"
import { EXTERNAL_WORK_FALLBACK_LABEL, externalCoverNames, msToArtDaySeconds, parseSheetRangeMs, parseSheetTimestampMs, splitGapByWindows, unionCoverNames } from "@/lib/domain/seguimiento"
import { isISODate, toArgTime, todayISO } from "@/lib/domain/date"
import { BACHE_MIN_SECONDS, ENGINE_DAY_END_SEC, INTRA_OVERTIME_DEFAULT_TOLERANCE_SECONDS, NOTIFICATION_GAP_THRESHOLD_SECONDS, SLACK_BACHE_MIN_SECONDS, accumulateCortitoBucketsByMemberDate, buildClosedBacheMessage, countCountedPauses, excessPeriodOfSecondsOfDay, netRangesOfGapSec, overlapBusySeconds, overlapWithBreaksSec, parseBacheDaySeconds, type ExcessBucket, type ExcessGapRange, type ExcessPiece, type MeetingBusyInterval, type SheetPauseTotals } from "@/lib/domain/baches"
import { loadSupabaseWorkByPersonByDates } from "@/lib/services/seguimiento"
import { refreshSheetInitiativeMetrics } from "@/lib/services/initiative-metrics"
import { replaceSheetUserDayTime } from "@/lib/db/repos/user-day-time-switch"
import { foldSheetUserDayUnion } from "@/lib/domain/user-day-time"
import { sendSlackDm } from "@/lib/services/slack-notifications"
import { goalRangeForType } from "@/lib/domain/goal"
import { getTaskById, listAllTasksWithSheetUrl, listTasks, setTaskLastSyncedAt, setTaskSheetCsvHash, setTaskSyncError } from "@/lib/db/repos/tasks-switch"
import { getMemberByPersonGlobal, listMembersByPersonIds, listMembersGlobalWithPerson, type StoredMember } from "@/lib/db/repos/members-switch"
import { listMeetingsByPersonsAndDates, type Meeting } from "@/lib/db/repos/meetings-switch"
import { listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import { notify, notificationsEnabled, type NotificationTarget } from "@/lib/services/notifications"
import type { SyncJobBudget } from "@/lib/services/sync-jobs"
import { normalizePersonName } from "@/lib/domain/person"
import {
  archiveTaskGoalWithPeriod,
  deleteTaskGoal as deleteTaskGoalRepo,
  getLatestStatDate,
  getTaskSheetDerived,
  insertSheetRows,
  insertTaskGoal,
  listAllActiveDailyGoals,
  listAllSheetRows,
  listSheetRowsByDates,
  listSheetRowsByMemberAndDates,
  listSheetRowsByMembers,
  listSheetRowsByMembersAndDate,
  listSheetRowsByMembersAndDates,
  listStatsAllTime,
  listStatsByDates,
  listStatsInRange,
  listTaskGoals,
  listTaskSheetMembers,
  listTaskDayFirstRows,
  replaceTaskSheetMembers,
  setTaskGoalStatus as setTaskGoalStatusRepo,
  updateTaskGoal as updateTaskGoalRepo,
  upsertDayStatsBatch,
  upsertTaskDayFirstRow,
  upsertTaskSheetDerived,
  upsertTaskSheetMember,
  touchTaskSheetDerivedComputedAt,
} from "@/lib/db/repos/task-sheets-switch"
import {
  gapExcessScopeKey,
  replaceGapExcessBucketsForTaskDates,
  type UpsertGapExcessBucketInput,
} from "@/lib/db/repos/gap-excess-buckets-switch"
import { listActiveExcessForTaskMember } from "@/lib/db/repos/gap-justifications-switch"

// ---------------------------------------------------------------------------
// URL de Google Sheets → CSV export
// ---------------------------------------------------------------------------

const SHEET_URL_PATTERN = /\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/
const GID_PATTERN = /[?#&]gid=(\d+)/

/**
 * Converts any google docs spreadsheet URL (edit/pubhtml/pub) into the
 * public CSV export URL. Returns null when the URL is not a Sheets URL.
 */
export function toCsvExportUrl(url: string): string | null {
  const id = url.match(SHEET_URL_PATTERN)?.[1]
  if (!id) return null
  const gid = url.match(GID_PATTERN)?.[1] ?? "0"
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`
}

export function parseSheetUrl(url: string): { id: string; gid: string } | null {
  const id = url.match(SHEET_URL_PATTERN)?.[1]
  if (!id) return null
  return { id, gid: url.match(GID_PATTERN)?.[1] ?? "0" }
}

/** Validates + normalizes a sheet URL for storage; null when invalid. */
export function normalizeSheetUrl(url: string | undefined | null): string | null {
  if (!url) return null
  const trimmed = url.trim()
  if (!trimmed) return null
  return parseSheetUrl(trimmed) ? trimmed : null
}

// ---------------------------------------------------------------------------
// Fetch + parse
// ---------------------------------------------------------------------------

/** Normaliza un header de CSV para el fuzzy match (lowercase + espacios → _). */
function normalizeHeaderToken(header: string): string {
  return header.trim().toLowerCase().replace(/\s+/g, "_")
}

/**
 * Sugiere el mapa de columnas para una hoja analizada, case-insensitive y
 * fuzzy: gana la coincidencia EXACTA de un header con un alias; si no, el
 * primer header que CONTIENE el token del alias. `results` junta TODOS los
 * headers que matchean cualquier alias de resultado (multi-site: Amazon +
 * Temu + Falabella, y cualquier otro). Sin match → null.
 */
export function suggestColumnMap(headers: string[]): SheetColumnMapSuggestion {
  const suggest = (aliases: readonly string[]): string | null => {
    const normalized = headers.map((h) => normalizeHeaderToken(h))
    for (const alias of aliases) {
      const aliasToken = normalizeHeaderToken(alias)
      const exactIndex = normalized.indexOf(aliasToken)
      if (exactIndex !== -1) return headers[exactIndex]
    }
    for (const alias of aliases) {
      const aliasToken = normalizeHeaderToken(alias)
      const partial = headers.find((h) => normalizeHeaderToken(h).includes(aliasToken))
      if (partial) return partial
    }
    return null
  }

  const resultTokens = [...RESULT_ALIASES, ...PRICE_SITES, "RESULT_"].map((alias) => normalizeHeaderToken(alias))
  // OFFERING_ATT_VALOR_DECISION / RIVAL_ATT_VALOR_DECISION contienen el token
  // "decision" (alias de resultado clásico): NO son columnas de resultado.
  const excludedTokens = [...OFFERING_ALIASES, ...RIVAL_ALIASES].map((alias) => normalizeHeaderToken(alias))
  const results: string[] = []
  for (const header of headers) {
    const token = normalizeHeaderToken(header)
    const matched = resultTokens.some((alias) => token === alias || token.includes(alias))
    if (!matched) continue
    if (excludedTokens.some((excluded) => token === excluded || token.includes(excluded))) continue
    results.push(header)
  }

  return {
    user: suggest(USER_ALIASES),
    date: suggest(DATE_ALIASES),
    status: suggest(STATUS_ALIASES),
    results,
    // Multi-resultado → se sugiere COMBINAR por defecto (cada fila cuenta 1
    // vez con el valor compuesto; el supervisor puede apagarlo en el form).
    combineResults: results.length >= 2,
    timestampStart: suggest(TIMESTAMP_START_ALIASES),
    timestampEnd: suggest(TIMESTAMP_END_ALIASES),
    detail: suggest(DETAIL_ALIASES),
    offeringAtt: suggest(OFFERING_ALIASES),
    rivalAtt: suggest(RIVAL_ALIASES),
  }
}

/**
 * Analiza la hoja de una URL (botón "Analizar" del form): descarga el CSV
 * público con el mismo fetch/timeout que el sync y devuelve los headers en
 * orden de planilla. No persiste nada.
 */
export async function analyzeTaskSheet(sheetUrl: string): Promise<{ headers: string[] }> {
  const exportUrl = toCsvExportUrl(sheetUrl)
  if (!exportUrl) throw new Error("La URL no es una planilla de Google Sheets válida.")
  const csv = await fetchSheetCsv(exportUrl)
  const records = parse(csv, {
    columns: true,
    trim: true,
    skip_empty_lines: true,
    skip_records_with_error: true,
    relax_column_count: true,
    bom: true,
  }) as Array<Record<string, string | undefined>>
  return { headers: records.length > 0 ? Object.keys(records[0]) : [] }
}

/**
 * Valida los roles REQUERIDOS del mapa por tarea: usuario, fecha y al menos
 * un resultado — SALVO Shipping (`shipping = true`, título "Shipping"), que
 * no tiene columna de resultados y cuenta cada fila trabajada como `done`.
 * Con `csvHeaders` chequea además que las columnas mapeadas
 * existan en la hoja (case-insensitive). Error claro → el catch del sync lo
 * persiste en last_sync_error.
 */
function assertMappedRequiredColumns(map: SheetColumnMap, csvHeaders?: string[], shipping = false): void {
  const hasRole = (value: string | null | undefined): boolean => Boolean(value?.trim())
  if (shipping) {
    if (map.results.some((r) => r.trim())) {
      throw new Error(
        "Para Shipping, IS_COMPLETED va en Estado, no en Resultado: desmapeá la columna de resultado.",
      )
    }
    if (!hasRole(map.user) || !hasRole(map.date)) {
      throw new Error("La iniciativa no tiene mapeadas las columnas requeridas (usuario, fecha, resultado).")
    }
    if (!hasRole(map.status)) {
      throw new Error("Para Shipping mapeá Estado → IS_COMPLETED.")
    }
    if (!hasRole(map.timestampStart) || !hasRole(map.timestampEnd)) {
      throw new Error("Para Shipping mapeá inicio/fin → START_TIME / FINISH_TIME.")
    }
    if (csvHeaders) {
      const normalizedHeaders = csvHeaders.map((h) => normalizeHeaderToken(h))
      const present = (column: string | null | undefined): boolean =>
        Boolean(column && normalizedHeaders.includes(normalizeHeaderToken(column)))
      if (!present(map.user) || !present(map.date)) {
        throw new Error("La iniciativa no tiene mapeadas las columnas requeridas (usuario, fecha, resultado).")
      }
      if (!present(map.status)) {
        throw new Error("Para Shipping mapeá Estado → IS_COMPLETED.")
      }
      if (!present(map.timestampStart) || !present(map.timestampEnd)) {
        throw new Error("Para Shipping mapeá inicio/fin → START_TIME / FINISH_TIME.")
      }
      const allRoles: Array<[string, string | null | undefined]> = [
        ["usuario", map.user],
        ["fecha", map.date],
        ["estado", map.status],
        ["time start", map.timestampStart],
        ["time end", map.timestampEnd],
        ["detalle", map.detail],
        ["offer att", map.offeringAtt],
        ["rival att", map.rivalAtt],
      ]
      for (const [role, column] of allRoles) {
        if (column && !present(column)) {
          throw new Error(`La columna "${column}" mapeada como ${role} no existe en la planilla (¿cambió el nombre?).`)
        }
      }
    }
    return
  }
  if (!hasRole(map.user) || !hasRole(map.date) || (!shipping && !(map.results.some((r) => r.trim())))) {
    throw new Error("La iniciativa no tiene mapeadas las columnas requeridas (usuario, fecha, resultado).")
  }
  if (csvHeaders) {
    const normalizedHeaders = csvHeaders.map((h) => normalizeHeaderToken(h))
    const present = (column: string | null | undefined): boolean =>
      Boolean(column && normalizedHeaders.includes(normalizeHeaderToken(column)))
    if (!present(map.user) || !present(map.date) || (!shipping && !map.results.some((r) => present(r)))) {
      throw new Error("La iniciativa no tiene mapeadas las columnas requeridas (usuario, fecha, resultado).")
    }
    // Validación de TODAS las columnas mapeadas (incluidas las opcionales):
    // una columna que no existe en la hoja produce valores vacíos en silencio
    // (p.ej. status = "" → cero filas contadas sin explicación). Fallo duro
    // con el nombre exacto para que el supervisor la corrija en el mapeo.
    const allRoles: Array<[string, string | null | undefined]> = [
      ["usuario", map.user],
      ["fecha", map.date],
      ["estado", map.status],
      ["time start", map.timestampStart],
      ["time end", map.timestampEnd],
      ["detalle", map.detail],
      ["offer att", map.offeringAtt],
      ["rival att", map.rivalAtt],
      ...map.results.map((result) => ["resultado", result] as [string, string]),
    ]
    for (const [role, column] of allRoles) {
      if (column && !present(column)) {
        throw new Error(`La columna "${column}" mapeada como ${role} no existe en la planilla (¿cambió el nombre?).`)
      }
    }
  }
}

/**
 * Reintentos del fetch de planillas: 3 intentos TOTAL con backoff + jitter
 * entre intentos. Vive SOLO alrededor del fetch (red/timeout/abort y HTTP
 * 429/5xx): parseo, validación y DB NO reintentan (fallan directo al catch
 * del sync, que persiste en last_sync_error). Cada intento conserva su
 * propio timeout de 30s.
 */
export const SHEET_FETCH_MAX_ATTEMPTS = 3
const SHEET_FETCH_TIMEOUT_MS = 30_000
const SHEET_FETCH_BASE_DELAY_MS = 400
const SHEET_FETCH_MAX_DELAY_MS = 4_000

/** Contexto para el log de reintentos (el sync lo tiene; analyze no). */
export type SheetFetchContext = { taskId?: string; taskTitle?: string }

/** Deps inyectables — solo para tests (prod usa fetch/sleep/console). */
export type SheetFetchDeps = {
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  random?: () => number
}

/** Solo 429 y 5xx son transitorios; 4xx (URL inválida, sin permiso) no. */
export function isRetryableSheetStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

/**
 * Backoff exponencial con jitter ("equal jitter"): intento 1 → ~base,
 * intento 2 → ~2×base, topado en MAX. `random` inyectable para tests.
 */
export function sheetFetchBackoffMs(attempt: number, random: () => number = Math.random): number {
  const exp = Math.min(SHEET_FETCH_BASE_DELAY_MS * 2 ** (attempt - 1), SHEET_FETCH_MAX_DELAY_MS)
  return Math.round(exp / 2 + random() * (exp / 2))
}

/**
 * Clasifica el error del fetch: reintentable = fallo de red (TypeError de
 * fetch), timeout/abort (TimeoutError/AbortError) o HTTP con status
 * transitorio (viaja en `.status`). Cualquier otro error (parseo,
 * validación, DB) NO reintenta.
 */
export function isRetryableSheetFetchError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status
  if (typeof status === "number") return isRetryableSheetStatus(status)
  if ((error as { name?: unknown } | null | undefined)?.name === "TimeoutError") return true
  if ((error as { name?: unknown } | null | undefined)?.name === "AbortError") return true
  if (error instanceof TypeError) return true
  const message = error instanceof Error ? error.message : String(error ?? "")
  return /fetch failed|network|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|timeout|timed out|aborted/i.test(message)
}

const defaultSheetFetchSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export async function fetchSheetCsv(url: string, ctx?: SheetFetchContext, deps?: SheetFetchDeps): Promise<string> {
  const fetchFn = deps?.fetchFn ?? fetch
  const sleep = deps?.sleep ?? defaultSheetFetchSleep
  const log = deps?.log ?? ((message: string) => console.warn(message))
  const random = deps?.random ?? Math.random
  const label = ctx?.taskId ? `"${ctx.taskTitle ?? "?"}" (${ctx.taskId})` : "analyze"
  let lastError: unknown
  for (let attempt = 1; attempt <= SHEET_FETCH_MAX_ATTEMPTS; attempt += 1) {
    const startedAt = Date.now()
    try {
      const response = await fetchFn(url, {
        signal: AbortSignal.timeout(SHEET_FETCH_TIMEOUT_MS),
        headers: { "User-Agent": "Tracker-Interno/1.0" },
        cache: "no-store",
      })
      if (!response.ok) {
        const httpError = new Error(`No se pudo descargar la planilla (HTTP ${response.status}).`)
        ;(httpError as { status?: number }).status = response.status
        throw httpError
      }
      return await response.text()
    } catch (error) {
      lastError = error
      const retryable = isRetryableSheetFetchError(error)
      const last = attempt === SHEET_FETCH_MAX_ATTEMPTS
      const message = error instanceof Error ? error.message : String(error ?? "")
      log(
        `[task-sheets] fetch planilla ${label} intento ${attempt}/${SHEET_FETCH_MAX_ATTEMPTS} (${Date.now() - startedAt}ms): ${message}${retryable && !last ? " — reintentando" : " (sin reintento)"}`,
      )
      if (!retryable || last) throw error
      await sleep(sheetFetchBackoffMs(attempt, random))
    }
  }
  throw lastError
}

/** dd/mm/aaaa → aaaa-mm-dd (fallback tolerante para planillas del cliente). */
function normalizeDate(value: string | undefined): string | null {
  const raw = (value ?? "").trim()
  if (!raw) return null
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10)
  // "2026-8-18" / "2026-08-18" (Price Validation usa Update date sin padding)
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`
  // "28/8/2026" o "28/8/2026 9:20:55" / "28/08/2026 09:20:55 AM" (TIM_DAY de
  // algunas planillas trae fecha + hora): se toma solo la parte de la fecha.
  const match = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[\sT].*)?$/)
  if (match) return `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`
  // "46262" — serial de fecha de Excel/Sheets (46262 = 28/08/2026): la hoja
  // muestra "28/08/2026 09:20:55" pero el CSV exporta la fecha como número.
  // Base 1899-12-30 (sistema 1900 con el quirk del 29/02/1900) + serial días.
  const serial = raw.match(/^(\d{4,5})(?:\.\d+)?$/)
  if (serial) {
    const date = new Date(Date.UTC(1899, 11, 30) + Number(serial[1]) * 86_400_000)
    return date.toISOString().slice(0, 10)
  }
  return null
}

// ---------------------------------------------------------------------------
// Aliases de columnas legacy (formato fijo del cliente) + mapa por tarea
// ---------------------------------------------------------------------------

/**
 * Grupos de aliases usados por el parsing legacy (`cell`) y por el sugerido
 * de columnas (`suggestColumnMap`). Los formatos del cliente usan mayúsculas
 * distintas (USER/USER_ID, TASK_STATUS/STATUS, FECHA/TIM_DAY/SEARCH_DATE,
 * DETAIL) y nunca cambian. NO renombrar: son los strings exactos de los
 * call sites históricos de `cell()`.
 */
export const USER_ALIASES = ["USER", "USER_ID"] as const
export const DATE_ALIASES = ["FECHA", "TIM_DAY", "SEARCH_DATE", "DATE", "UPDATE DATE"] as const
export const STATUS_ALIASES = ["TASK_STATUS", "STATUS", "IS_COMPLETED"] as const
/**
 * Columnas de ID de producto del origen. Se guardan en task_sheet_rows
 * (product_id) para dedupe de duplicados: el origen exporta la MISMA fila
 * dos veces (mismo GLOBAL_USER_PRODUCT_ID, misma ventana) y sin esto cada
 * copia contaría un bache. Solo se usa si la columna existe en el CSV.
 */
export const PRODUCT_ID_ALIASES = ["GLOBAL_USER_PRODUCT_ID", "PRODUCT_ID", "USER_PRODUCT_ID"] as const
/**
 * Columna de site del origen (M6: MLB/MLM). Solo la usa el gate per-site de
 * M6 (isPerSiteCounting): en el resto de las tareas se lee pero no integra
 * ninguna clave (comportamiento byte-idéntico).
 */
export const SITE_ALIASES = ["SIT_SITE_ID"] as const
/**
 * Conteo por site SOLO para M6 ("solo se trabaja con un solo id" POR SITE).
 *
 * M6 exporta UNA fila física por site del mismo producto (mismo
 * GLOBAL_USER_PRODUCT_ID, mismos timestamps — ej. U5068792079 MLB soft +
 * MLM soft): con la clave global (member|date|productId) la 2da fila se
 * descartaba y cada producto contaba 1. El negocio quiere que en M6 cada
 * site cuente (not_found MLB + soft MLM = 2). Se reconoce por TÍTULO ("M6":
 * la planilla de ecardoso con sheet MLB/MLM, sin mapa de columnas) — el id
 * es un UUID por ambiente y el título es el identificador estable.
 * Resto de tareas: false → clave y conteo byte-idénticos.
 */
export function isPerSiteCounting(task: { title: string }): boolean {
  return task.title.trim().toLowerCase() === "m6"
}
/**
 * Vista unificada + sync sin resultados SOLO para Shipping ("solo se trabaja
 * con lo hecho": cada fila con IS_COMPLETED verdadero cuenta como `done`,
 * sin columna de resultados). Se reconoce por TÍTULO — mismo patrón que
 * `isPerSiteCounting` (el id es un UUID por ambiente y el título es el
 * identificador estable). Único branch por título del repo además de M6.
 * Resto de tareas: false → sync y vista byte-idénticos.
 */
export function isShippingTask(task: { title: string }): boolean {
  return task.title.trim().toLowerCase() === "shipping"
}
export const RESULT_ALIASES = ["FINAL_RESULT", "DECISION"] as const
export const TIMESTAMP_START_ALIASES = ["TIMESTAMP_START", "TIMESTAMP_INIT", "START_TIME"] as const
export const TIMESTAMP_END_ALIASES = ["TIMESTAMP_END", "TIMESTAMP_FINISH", "FINISH_TIME"] as const
export const DETAIL_ALIASES = ["DETAIL"] as const
export const OFFERING_ALIASES = ["OFFERING_ATT_VALOR_DECISION"] as const
export const RIVAL_ALIASES = ["RIVAL_ATT_VALOR_DECISION"] as const
/**
 * Duración por tarea de Shipping (TIME_PER_TASK `H:MM:SS`): SOLO fallback de
 * `elapsed` cuando los timestamps faltan o no parsean — NUNCA columna de
 * resultado (no integra RESULT_ALIASES ni la sugerencia de resultados).
 */
export const TIME_SPENT_ALIASES = ["TIME_PER_TASK", "TIME_SPENT"] as const

/**
 * Planilla de PRICE VALIDATION: 3 columnas RESULTADO_* (Amazon/Temu/Falabella).
 * Cada columna es un resultado INDEPENDIENTE. Devuelve los 3 resultados
 * clasificados, o null si la fila/planilla no es de ese tipo.
 */
export const PRICE_SITES = ["RESULTADO_AMAZON", "RESULTADO_TEMU", "RESULTADO_FALABELLA"] as const

/**
 * Mapa de columnas REALES de la hoja por rol (migración 048). Persistido como
 * JSON en tasks.sheet_column_map; lo parsea el servicio. `null` en un rol =
 * no usar esa columna (semántica legacy del rol cuando NO hay mapa).
 */
export type SheetColumnMap = {
  user: string | null
  date: string | null
  status: string | null
  results: string[]
  /**
   * Modo COMBINAR (true): cada fila cuenta UNA vez con el valor compuesto
   * crudo de todas las columnas de resultado (join "+" lowercase, ej.
   * "match+not_found") y el gate de estado clásico aplica (status mapeado →
   * solo done/Completed; ausente → todas las filas cuentan).
   */
  combineResults?: boolean
  timestampStart: string | null
  timestampEnd: string | null
  detail: string | null
  offeringAtt: string | null
  rivalAtt: string | null
}

/** Sugerencia de `suggestColumnMap` — misma forma que SheetColumnMap. */
export type SheetColumnMapSuggestion = SheetColumnMap

/** JSON de tasks.sheet_column_map → SheetColumnMap; JSON inválido → null (legacy). */
export function parseSheetColumnMap(json: string | null | undefined): SheetColumnMap | null {
  if (!json) return null
  try {
    const parsed = JSON.parse(json) as Partial<SheetColumnMap>
    if (!parsed || typeof parsed !== "object") return null
    return {
      user: typeof parsed.user === "string" ? parsed.user : null,
      date: typeof parsed.date === "string" ? parsed.date : null,
      status: typeof parsed.status === "string" ? parsed.status : null,
      results: Array.isArray(parsed.results) ? parsed.results.filter((r): r is string => typeof r === "string") : [],
      combineResults: parsed.combineResults === true,
      timestampStart: typeof parsed.timestampStart === "string" ? parsed.timestampStart : null,
      timestampEnd: typeof parsed.timestampEnd === "string" ? parsed.timestampEnd : null,
      detail: typeof parsed.detail === "string" ? parsed.detail : null,
      offeringAtt: typeof parsed.offeringAtt === "string" ? parsed.offeringAtt : null,
      rivalAtt: typeof parsed.rivalAtt === "string" ? parsed.rivalAtt : null,
    }
  } catch {
    return null
  }
}

/**
 * Lee una celda del CSV probando varios nombres de columna, case-insensitive.
 * Los formatos del cliente usan mayúsculas distintas (USER/USER_ID,
 * TASK_STATUS/STATUS, FECHA/TIM_DAY/SEARCH_DATE, DETAIL) y nunca cambian.
 */
function cell(row: Record<string, string | undefined>, ...names: string[]): string {
  return cellFromMap(lowerKeyMap(row), ...names)
}

/** Índice case-insensitive de las claves de una fila del CSV. */
function lowerKeyMap(row: Record<string, string | undefined>): Map<string, string | undefined> {
  const lowerToValue = new Map<string, string | undefined>()
  for (const key of Object.keys(row)) {
    lowerToValue.set(key.toLowerCase(), row[key])
  }
  return lowerToValue
}

/** Celda por aliases sobre un índice ya construido (evita rebuilds por celda). */
function cellFromMap(lower: Map<string, string | undefined>, ...names: string[]): string {
  for (const name of names) {
    const value = lower.get(name.toLowerCase())
    if (value !== undefined && value.trim() !== "") return value.trim()
  }
  return ""
}

/**
 * Celda por columna REAL del mapa por tarea (case-insensitive). Mismo
 * mecanismo que `cell`, pero con el nombre de columna guardado en el mapa.
 * Columna ausente/vacía → "" (rol opcional ausente se saltea; los roles
 * requeridos se validan antes del loop).
 */
function cellFromColumn(lower: Map<string, string | undefined>, columnName: string | null | undefined): string {
  if (!columnName) return ""
  const value = lower.get(columnName.trim().toLowerCase())
  if (value !== undefined && value.trim() !== "") return value.trim()
  return ""
}

/** Clasifica un valor crudo de resultado (misma regla del parseo CSV). */
export function classifyResult(value: string | undefined): SheetResult | "omitted" {
  const raw = (value ?? "").trim().toLowerCase()
  if (!raw) return "other"
  // "Omitted_Hard_Match": duplicado del mismo GLOBAL_USER_PRODUCT_ID en otro
  // site, saltado por la plataforma porque el primero ya dio hard match.
  // No es un hard match real: esa fila no se registra en el dashboard.
  if (raw.includes("omitted")) return "omitted"
  // "not_found" contiene la substring "found" → va ANTES que el check found.
  if (raw.includes("not_found") || raw.includes("notfound")) return "not_found"
  // Price Validation: la planilla solo tiene Found / Not_Found.
  if (raw.includes("found")) return "found"
  // "No_Match" (tag_dataset) es un resultado propio: la plataforma NO encontró
  // el producto. Se distingue de "not_found" (el operador no aparece en la
  // planilla de miembros). Va ANTES del check de hard/soft.
  if (raw.includes("no_match") || raw.includes("no match")) return "no_match"
  if (raw.includes("hard")) return "hard_match"
  if (raw.includes("soft")) return "soft_match"
  return "other"
}

/**
 * Gate de estado de Shipping: SOLO cuentan las filas con IS_COMPLETED
 * verdadero. Truthy (case-insensitive, trimmeado): `true`, `1`, `done`,
 * `completed`, `yes`, `si`, `sí`, `y`, `t`, `verdadero`. Todo lo demás
 * (incluido vacío) = skip silencioso, igual que el status gate clásico.
 */
export function isCompletedTruthy(value: string | undefined | null): boolean {
  const raw = (value ?? "").trim().toLowerCase()
  return (
    raw === "true" ||
    raw === "1" ||
    raw === "done" ||
    raw === "completed" ||
    raw === "yes" ||
    raw === "si" ||
    raw === "sí" ||
    raw === "y" ||
    raw === "t" ||
    raw === "verdadero"
  )
}

/**
 * Planilla de PRICE VALIDATION: 3 columnas RESULTADO_* (Amazon/Temu/Falabella).
 * Cada columna es un resultado INDEPENDIENTE. Devuelve los 3 resultados
 * clasificados, o null si la fila/planilla no es de ese tipo.
 */
function multiSiteResults(row: Record<string, string | undefined>): Array<SheetResult | "omitted"> | null {
  const values = PRICE_SITES.map((col) => cell(row, col))
  if (values.every((v) => v === "")) return null
  return values.map((v) => classifyResult(v))
}

/**
 * ms de un timestamp de planilla. Acepta ISO 8601 / "YYYY-MM-DD HH:MM:SS"
 * (via new Date), el formato del cliente "dd/mm/yyyy HH:MM:SS" (naive,
 * construido en UTC para que la resta sea independiente del TZ del server)
 * y "HH:MM:SS a.m./p.m." de Price Validation (naive, sobre el epoch).
 */
function parseTimestampMs(value: string): number {
  const trimmed = value.trim()
  const eu = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{2}):(\d{2}):(\d{2})$/)
  if (eu) {
    const [, d, m, y, h, min, s] = eu.map(Number)
    return Date.UTC(y, m - 1, d, h, min, s)
  }
  // "12:08:34 p.m." — hora local sin fecha (Price Validation). Se compara
  // sobre el mismo día arbitrario, solo importa la diferencia.
  const amp = trimmed.match(/^(\d{1,2}):(\d{2}):(\d{2}) ?([ap])\.?m\.?$/i)
  if (amp) {
    const [, h, min, s, meridiem] = amp
    let hour = Number(h)
    if (meridiem.toLowerCase() === "p" && hour < 12) hour += 12
    if (meridiem.toLowerCase() === "a" && hour === 12) hour = 0
    return Date.UTC(2026, 0, 1, hour, Number(min), Number(s))
  }
  return new Date(trimmed.replace(" ", "T")).getTime()
}

/**
 * Parse a timestamp string from the sheet (ISO 8601, "YYYY-MM-DD HH:MM:SS",
 * the client's "dd/mm/yyyy HH:MM:SS", or Price Validation "HH:MM:SS a.m./p.m.").
 * Returns elapsed seconds or null when unparseable / non-positive.
 */
export function parseElapsed(startStr: string | undefined, endStr: string | undefined): number | null {
  const start = (startStr ?? "").trim()
  const end = (endStr ?? "").trim()
  if (!start || !end) return null
  const startMs = parseTimestampMs(start)
  const endMs = parseTimestampMs(end)
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return null
  const seconds = Math.round((endMs - startMs) / 1000)
  return seconds > 0 ? seconds : null
}

/**
 * Parse de TIME_PER_TASK (fallback de `elapsed` SOLO en Shipping, cuando los
 * timestamps faltan o no parsean — los timestamps siempre mandan). Acepta
 * `H:MM:SS`, `MM:SS` o número (= segundos). No parsea o <= 0 → null (la fila
 * igual cuenta como `done`, igual que `fin <= inicio`).
 */
export function parseDurationSeconds(value: string | undefined | null): number | null {
  const trimmed = (value ?? "").trim()
  if (!trimmed) return null
  const parts = trimmed.split(":").map((part) => part.trim())
  if (parts.length > 1) {
    if (!parts.every((part) => /^\d+$/.test(part))) return null
    const numbers = parts.map(Number)
    const seconds =
      numbers.length === 3
        ? numbers[0] * 3600 + numbers[1] * 60 + numbers[2]
        : numbers.length === 2
          ? numbers[0] * 60 + numbers[1]
          : NaN
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null
  }
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null
  const seconds = Math.round(Number(trimmed))
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

/**
 * Normaliza un timestamp de la planilla a "YYYY-MM-DD HH:MM:SS". La planilla
 * ya entrega la hora local correcta (el desfase UTC-4 se resolvió del lado
 * de la hoja). Acepta ISO 8601, "YYYY-MM-DD HH:MM:SS", el formato del
 * cliente "dd/mm/yyyy HH:MM:SS" y el de Price Validation "HH:MM:SS a.m./p.m."
 * (hora local sin fecha → se completa con `date`). Si el parseo falla,
 * devuelve el original sin tocar.
 */
export function normalizeTimestamp(raw: string | undefined, date?: string): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  // dd/mm/yyyy HH:MM:SS (tag_dataset) → YYYY-MM-DD HH:MM:SS
  const eu = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/)
  if (eu) {
    const [, d, m, y, h, min, s] = eu
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")} ${h}:${min}:${s}`
  }
  // Price Validation: "12:08:34 p.m." / "11:45:45 a.m." — hora local del día
  // de la fila (Update date). Sin fecha en la celda.
  const amp = trimmed.match(/^(\d{1,2}):(\d{2}):(\d{2}) ?([ap])\.?m\.?$/i)
  if (amp && date) {
    const [, h, min, s, meridiem] = amp
    let hour = Number(h)
    if (meridiem.toLowerCase() === "p" && hour < 12) hour += 12
    if (meridiem.toLowerCase() === "a" && hour === 12) hour = 0
    return `${date} ${String(hour).padStart(2, "0")}:${min}:${s}`
  }
  // Acepta ISO 8601 ("2025-08-09T05:08:08Z") o "YYYY-MM-DD HH:MM:SS"
  const d = new Date(trimmed.replace(" ", "T"))
  if (Number.isNaN(d.getTime())) return trimmed
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  const h = String(d.getHours()).padStart(2, "0")
  const min = String(d.getMinutes()).padStart(2, "0")
  const sec = String(d.getSeconds()).padStart(2, "0")
  return `${y}-${m}-${day} ${h}:${min}:${sec}`
}

/** Hora sola `H:MM:SS` (START_TIME/FINISH_TIME de Shipping van sin fecha). */
const SHIPPING_TIME_ONLY_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/

/**
 * Combina un timestamp de Shipping con el día de Fecha → "YYYY-MM-DD
 * HH:MM:SS". La hora sola se ancla al `fallbackDay`; un timestamp que ya trae
 * fecha propia la conserva (el fallback se ignora). Sin día o sin parseo →
 * null.
 */
function combineShippingTimestamp(raw: string | undefined, fallbackDay: string | null): string | null {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return null
  const bare = trimmed.match(SHIPPING_TIME_ONLY_RE)
  if (bare && fallbackDay) {
    const [, h, m, s] = bare
    return `${fallbackDay} ${h.padStart(2, "0")}:${m}:${s ?? "00"}`
  }
  const normalized = normalizeTimestamp(trimmed, fallbackDay ?? undefined)
  return normalized && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(normalized) ? normalized : null
}

/**
 * Fecha + ventana de UNA fila de Shipping. Fecha = día de START_TIME
 * combinado con Fecha: si Fecha trae un día distinto al de START_TIME, manda
 * START_TIME (el fin de hora sola se re-ancla a ese día; un fin con fecha
 * propia distinta voltea la fila). START y FINISH deben ser mismo día (par
 * same-day como M6; si no, null = skip). Sin timestamps, la fecha sale de
 * Fecha (el elapsed cae al fallback TIME_PER_TASK).
 */
function shippingWindow(
  fechaRaw: string,
  startRaw: string,
  endRaw: string,
): { date: string; start: string | null; end: string | null } | null {
  const fechaDay = normalizeDate(fechaRaw)
  const start = combineShippingTimestamp(startRaw, fechaDay)
  let end = combineShippingTimestamp(endRaw, fechaDay)
  const startDay = start?.slice(0, 10) ?? null
  // START manda sobre Fecha: el fin de hora sola se re-ancla al día del
  // inicio cuando difiere del de Fecha.
  if (startDay && fechaDay && startDay !== fechaDay) {
    const reAnchored = combineShippingTimestamp(endRaw, startDay)
    if (reAnchored) end = reAnchored
  }
  const endDay = end?.slice(0, 10) ?? null
  if (startDay && endDay && startDay !== endDay) return null
  const date = startDay ?? endDay ?? fechaDay
  if (!date || !isISODate(date)) return null
  return { date, start, end }
}

/**
 * Almuerzo: 13:00–14:00 + 5 min de gracia a cada lado (12:55–14:05).
 * Los gaps que caen dentro de esta ventana NO se contabilizan como baches.
 */
const LUNCH_GRACE_START_SEC = (12 * 60 + 55) * 60 // 12:55
const LUNCH_GRACE_END_SEC = (14 * 60 + 5) * 60 // 14:05

/**
 * Umbral mínimo de bache: los gaps menores a 2 minutos no se contabilizan.
 * Las tareas tardan segundos a ~1m40s, así que el tiempo entre tarea y
 * tarea en ese rango es el ritmo normal de trabajo, no una desconexión.
 */
export const MIN_GAP_SECONDS = 2 * 60

/**
 * Corte del modelo inmutable: las filas de planilla SOLO se insertan desde
 * esta fecha en adelante (histórico previo sellado, nunca se re-procesa).
 * Cambiar esto re-abre el procesamiento de fechas anteriores al corte.
 */
export const SYNC_FROM_DATE = "2026-08-13"

/** "YYYY-MM-DD HH:MM:SS" → segundos dentro del día (naive, sin TZ). */
export function secondsOfDay(timestamp: string): number {
  const match = timestamp.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/)
  if (!match) return NaN
  return Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4])
}

/**
 * Recorta [fromSec, toSec] al corte del motor (17:30 ART). `null` cuando no
 * queda ancho (arranca en/después del corte): la cola posterior a las 17:30 no
 * es trabajo ni espera. Fuente única del corte para planilla.
 */
export function clipSheetDaySeconds(
  fromSec: number,
  toSec: number,
): { fromSec: number; toSec: number } | null {
  if (!Number.isFinite(fromSec) || !Number.isFinite(toSec)) return null
  const from = Math.max(0, fromSec)
  const to = Math.min(ENGINE_DAY_END_SEC, toSec)
  return to > from ? { fromSec: from, toSec: to } : null
}

/** "YYYY-MM-DD HH:MM:SS" con la hora CAPEADA al corte del motor (17:30). */
export function capSheetStampToEngineDay(timestamp: string): string | null {
  const fromSec = secondsOfDay(timestamp)
  if (!Number.isFinite(fromSec)) return null
  const seconds = Math.min(fromSec, ENGINE_DAY_END_SEC)
  const hh = String(Math.floor(seconds / 3600) % 24).padStart(2, "0")
  const mm = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")
  const ss = String(Math.floor(seconds % 60)).padStart(2, "0")
  return `${timestamp.slice(0, 10)} ${hh}:${mm}:${ss}`
}

/** "YYYY-MM-DD HH:MM:SS" recortado al corte del motor; `null` si no queda. */
export function clipSheetStampToEngineDay(timestamp: string): string | null {
  const fromSec = secondsOfDay(timestamp)
  if (!Number.isFinite(fromSec) || fromSec >= ENGINE_DAY_END_SEC) return null
  return capSheetStampToEngineDay(timestamp)
}

// ---------------------------------------------------------------------------
// Exclusión de reuniones de Google Calendar del tiempo muerto (Fase 3
// google-calendar-meetings). Mismo mecanismo que la gracia de almuerzo: se
// resta del gap bruto el tramo que cae dentro de una reunión de la persona.
// ---------------------------------------------------------------------------

/** Tramo "ocupado" (reunión) en segundos del día ART. */
export type BusyInterval = { startSec: number; endSec: number }

/** ISO con offset → segundos desde medianoche ART (UTC-3). */
export function isoToDaySeconds(iso: string): number {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return NaN
  // ART = UTC-3: para pasar de UTC (instante) a hora ART se RESTA 3.
  // (getUTCHours - 3 + 24) % 24, minutos/segundos quedan iguales.
  const artHour = (d.getUTCHours() - 3 + 24) % 24
  return artHour * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds()
}

/** Reuniones → busy intervals válidos del día (misma persona/fecha). */
export function meetingsToBusy(meetings: Meeting[]): BusyInterval[] {
  const busy: BusyInterval[] = []
  for (const m of meetings) {
    const startSec = isoToDaySeconds(m.start)
    const endSec = isoToDaySeconds(m.end)
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
      busy.push({ startSec, endSec })
    }
  }
  return busy
}

/**
 * Superposición total de [fromSec, toSec] con los busy intervals. Los busy se
 * procesan ordenados y se mergea el cursor para no contar dos veces cuando las
 * reuniones se solapan entre sí. Fuente única en dominio (`overlapBusySeconds`,
 * client-safe); este wrapper conserva el nombre histórico para callers del
 * service. OJO: es overlap sobre el WALL — la detección (`effectiveGapSeconds`)
 * usa overlap por pieza post-split (neto post-pausas, anti doble-resta).
 */
export function overlapWithBusy(fromSec: number, toSec: number, busy: BusyInterval[]): number {
  return overlapBusySeconds(fromSec, toSec, busy as MeetingBusyInterval[])
}

/**
 * Índice `memberId|date` → busy intervals de las reuniones de la persona de
 * ese member. Resuelve member → person_id vía listMembersGlobalWithPerson y
 * precarga las reuniones por (persona, fecha) en UNA consulta (sin N+1).
 */
export async function buildBusyIndex(
  allRows: Array<Pick<TaskSheetRow, "memberId" | "date">>,
  roster?: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>,
): Promise<Map<string, BusyInterval[]>> {
  const members = roster ?? await listMembersGlobalWithPerson()
  const memberToPerson = new Map<string, string>()
  for (const m of members) {
    if (m.personId) memberToPerson.set(m.id, m.personId)
  }
  const personIds = [
    ...new Set(allRows.map((r) => memberToPerson.get(r.memberId)).filter((x): x is string => Boolean(x))),
  ]
  const dates = [...new Set(allRows.map((r) => r.date))]
  // Fanout member→person: los members con personId NULL nunca reciben busy
  // (no hay persona de Calendar que mapear). Se loguea el skip sin romper.
  const skippedNoPerson = allRows.filter((r) => !memberToPerson.get(r.memberId)).length
  if (skippedNoPerson > 0) {
    console.log(`[task-sheets] busy: ${skippedNoPerson} filas sin personId (skip, sin reuniones)`)
  }
  const meetings = await listMeetingsByPersonsAndDates(personIds, dates)

  const byPersonDate = new Map<string, Meeting[]>()
  for (const m of meetings) {
    const key = `${m.personId}|${m.dateArt}`
    let arr = byPersonDate.get(key)
    if (!arr) {
      arr = []
      byPersonDate.set(key, arr)
    }
    arr.push(m)
  }

  const index = new Map<string, BusyInterval[]>()
  for (const row of allRows) {
    const personId = memberToPerson.get(row.memberId)
    if (!personId) continue
    const meetingsOf = byPersonDate.get(`${personId}|${row.date}`)
    if (meetingsOf && meetingsOf.length > 0) {
      index.set(`${row.memberId}|${row.date}`, meetingsToBusy(meetingsOf))
    }
  }
  return index
}

/**
 * Gap efectivo entre dos timestamps del MISMO día: al gap bruto se le resta
 * la porción que cae dentro de la ventana de almuerzo con gracia
 * (12:55–14:05), los breaks fijos (11:00–11:15 / 16:00–16:15, sin gracia) y
 * la que cae dentro de una reunión de Google Calendar (`busy`). Devuelve 0
 * cuando el gap cae entero en pausas/reuniones (ej: tarea 12:55 → 14:01).
 *
 * Shim canónico (baches-unificados 2026-09-14): el split delega a
 * `splitGapByWindows` (misma matemática que Supabase/timeline); busy sigue
 * como input aditivo sobre las piezas post-split (nunca sobre el wall —
 * anti doble-resta pausas∩meeting).
 */
export function effectiveGapSeconds(fromISO: string, toISO: string, busy: BusyInterval[] = []): number {
  const fromSecRaw = secondsOfDay(fromISO)
  const toSecRaw = secondsOfDay(toISO)
  if (Number.isNaN(fromSecRaw) || Number.isNaN(toSecRaw)) return NaN
  // Corte duro de jornada (17:30 ART): la cola posterior no cuenta. Recortar
  // acá cubre inter, intra, exceso y el tope de justificación de una sola vez.
  const clipped = clipSheetDaySeconds(fromSecRaw, toSecRaw)
  if (!clipped) return 0
  const fromSec = clipped.fromSec
  const toSec = clipped.toSec
  const rawGap = toSec - fromSec
  if (rawGap <= 0) return 0
  // Wall ART → ms UTC ficticios anclados a la medianoche ART del día (el
  // splitter evalúa en hora ART; con este anclaje los segundos coinciden con
  // secondsOfDay y la matemática lunch+breaks es idéntica).
  const dateMatch = fromISO.slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (dateMatch) {
    const midnightMs = Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]), 3, 0, 0)
    const { pieces } = splitGapByWindows(midnightMs + fromSec * 1000, midnightMs + toSec * 1000)
    let net = pieces.reduce((s, p) => s + p.seconds, 0)
    // Reunión DESPUÉS de las pausas (anti doble-resta): overlap por pieza
    // post-split, nunca sobre el wall. Una reunión 100 % dentro de
    // almuerzo/breaks da 0 (el splitter ya la excluyó).
    if (busy.length > 0) {
      const dayMidnightMs = midnightMs
      for (const p of pieces) {
        const pFromSec = (p.startMs - dayMidnightMs) / 1000
        const pToSec = (p.endMs - dayMidnightMs) / 1000
        net = Math.max(0, net - overlapWithBusy(pFromSec, pToSec, busy))
      }
    }
    return Math.max(0, net)
  }
  // Fallback a la fórmula legacy si la fecha no parsea (nunca en filas reales
  // "YYYY-MM-DD HH:MM:SS"): raw − lunch − breaks − meeting post-pausas.
  const lunchOverlap = Math.max(0, Math.min(toSec, LUNCH_GRACE_END_SEC) - Math.max(fromSec, LUNCH_GRACE_START_SEC))
  const breakOverlap = overlapWithBreaksSec(fromSec, toSec)
  const base = Math.max(0, rawGap - lunchOverlap - breakOverlap)
  const meetingOverlap = Math.max(
    0,
    overlapWithBusy(fromSec, toSec, busy) -
      overlapWithBusy(
        Math.max(fromSec, LUNCH_GRACE_START_SEC),
        Math.min(toSec, LUNCH_GRACE_END_SEC),
        busy,
      ),
  )
  // Nota: el fallback no descuenta breaks dentro de meetings (edge raro de
  // 15 min); el camino con fecha (100 % de filas reales) sí es exacto vía
  // piezas post-split.
  return Math.max(0, base - meetingOverlap)
}

/**
 * Gap real entre dos filas consecutivas del MISMO día.
 *
 * Shim canónico (baches-unificados): delega a `effectiveGapSeconds` (que a su
 * vez usa `splitGapByWindows`); solo conserva la regla de lote (OVERLAP real →
 * finish→finish). Devuelve NaN cuando no se puede calcular; 0 sin tiempo libre.
 *
 * La REGLA del modelo es una sola: `G = curr.start − prev.finish`, y `G <= M` es
 * transición normal (nunca bache, nunca exceso). Las dos ramas son:
 * - Caso secuencial (M6): `curr.start >= prev.finish` → `G = curr.start − prev.finish`.
 *   La IGUALDAD (`curr.start === prev.finish`, filas que SE TOCAN) cae acá y da
 *   `G = 0`: no hay hueco entre dos filas pegadas, así que se ignora como
 *   cualquier otro gap de ancho cero. Antes la igualdad caía en la rama de
 *   lote y medía `prev.finish → curr.finish`, es decir el SPAN ENTERO de la
 *   fila actual — y con los baches intra encima el header contaba ese
 *   remanente DOS veces (una como inter + otra como intra `net − M`), dejando
 *   `pauseTotals.seconds` POR ENCIMA del span real del día (ej: 9240 s para un
 *   día de 8400 s; el correcto es 7020 s). Decisión de producto 2026-09-30.
 * - Caso lote (tag_dataset): la web app asigna bloques de 10 tareas con el
 *   MISMO Timestamp_Init, así que hay OVERLAP REAL (`curr.start < prev.finish`)
 *   y el tiempo libre es la diferencia entre los Timestamp_Finish consecutivos
 *   (el operador completó prev en prev.finish y completó curr en curr.finish).
 *
 * La comparación del lote es ESTRICTA (`<`): tocar no es solapar.
 */
export function gapBetweenRows(prevEnd: string, currStart: string, currEnd: string, busy: BusyInterval[] = []): number {
  const fromSec = secondsOfDay(prevEnd)
  const startSec = secondsOfDay(currStart)
  const endSec = secondsOfDay(currEnd)
  if (Number.isNaN(fromSec) || Number.isNaN(startSec) || Number.isNaN(endSec)) return NaN

  if (startSec >= fromSec) {
    // Secuencial (incluye el contacto): el tiempo libre es del fin de la
    // anterior al inicio de la actual. Con `curr.start === prev.finish` el gap
    // bruto es 0 y `effectiveGapSeconds` devuelve 0 (ignorado).
    return effectiveGapSeconds(prevEnd, currStart, busy)
  }
  // Lote (OVERLAP real, `curr.start < prev.finish`): el tiempo libre es entre los
  // finishes (si la actual terminó después).
  if (endSec <= fromSec) return 0
  return effectiveGapSeconds(prevEnd, currEnd, busy)
}

// ---------------------------------------------------------------------------
// Señales de notificación post-sync (auto-notifications, Fase 1)
//
// Detectores de planilla: gaps > 15 min y error de sync. Viven ACÁ (junto a
// gapBetweenRows/effectiveGapSeconds/secondsOfDay) en lugar de en
// lib/services/notifications.ts — evita un import circular entre los dos
// servicios y comparte los helpers privados del cálculo de gaps. La capa de
// entrega (notify + canal in-app) queda en notifications.ts intacta.
// ---------------------------------------------------------------------------

/**
 * Umbral FIJO para notificaciones de gaps (15 min). Fuente única:
 * `lib/domain/baches.ts` (re-export de compat: antes vivía acá y
 * `lib/services/seguimiento.ts` lo importaba desde este módulo, lo que
 * forzaba el `require` diferido con ciclo — hotfix 2026-09-17).
 */
export { NOTIFICATION_GAP_THRESHOLD_SECONDS } from "@/lib/domain/baches"

/** Un gap notificable: ventana from→to y duración efectiva (post-almuerzo). */
export type SheetGapSignal = {
  memberId: string
  date: string
  from: string
  to: string
  seconds: number
  /**
   * Tipo de bache: "inter" (entre fin de una tarea e inicio de la siguiente,
   * o finish→finish en lote) o "intra" (ventana Init→Finish de UNA fila
   * anómala ≥ 15 min). El copy de Slack lo distingue.
   */
  kind: "inter" | "intra"
}

/**
 * Dedupe por VENTANA: (memberId, date, from, to) idéntico → se conserva la
 * primera. Es la defensa final contra duplicados del ORIGEN (misma fila
 * física exportada dos veces): aunque las copias ya estén en la BD, una
 * ventana idéntica jamás cuenta dos veces como bache.
 */
export function dedupeGapSignals(signals: SheetGapSignal[]): SheetGapSignal[] {
  const seen = new Set<string>()
  const out: SheetGapSignal[] = []
  for (const signal of signals) {
    const key = `${signal.memberId}|${signal.date}|${signal.from}|${signal.to}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(signal)
  }
  return out
}

/**
 * Ventana de trabajo EXTRA (otra fuente u otra tarea) en segundos del día
 * ART — misma unidad que secondsOfDay: sirve para marcar señales cubiertas
 * por un cambio de iniciativa cross-fuente (el hueco en A no es bache si la
 * persona trabajaba en B). La construye el caller desde ventanas de planilla
 * (secondsOfDay directo, ya son hora local) o intervalos Supabase (ms UTC →
 * segundos ART).
 */
export type CoverageWindowSec = { startSec: number; endSec: number }

/**
 * true = la ventana [fromSec, toSec] pisa alguna ventana de cobertura
 * (overlap estricto de interiores: tocarse en el borde es contigüidad, no
 * cobertura — espejo de intervalsOverlapMs del dominio).
 */
export function isCoveredByWindows(
  fromSec: number,
  toSec: number,
  windows: ReadonlyArray<CoverageWindowSec>,
): boolean {
  return windows.some((w) => w.startSec < toSec && w.endSec > fromSec)
}

/**
 * Gaps efectivos > umbral FIJO de notificación sobre rows acumuladas — el
 * MISMO algoritmo del sync (orden por timestamp_start, gapBetweenRows con
 * gracia de almuerzo). Reusa rows ya cargadas: cero lecturas extra (sin
 * N+1). Función pura: no escribe nada.
 *
 * `extraCoverageByMemberDate` (opcional, key `memberId|date`): cobertura de
 * OTRAS fuentes/tareas — las señales que pisan esa cobertura se saltan (la
 * persona siguió trabajando en otra iniciativa: cambio, no bache). Sin el
 * mapa el comportamiento es el de siempre.
 */
export function computeSheetGaps(
  allRows: TaskSheetRow[],
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]> = new Map(),
  extraCoverageByMemberDate: ReadonlyMap<string, ReadonlyArray<CoverageWindowSec>> = new Map(),
): SheetGapSignal[] {
  const byMemberDate = new Map<string, TaskSheetRow[]>()
  for (const row of allRows) {
    if (!row.timestampStart || !row.timestampEnd) continue
    const key = `${row.memberId}|${row.date}`
    let group = byMemberDate.get(key)
    if (!group) {
      group = []
      byMemberDate.set(key, group)
    }
    group.push(row)
  }

  const signals: SheetGapSignal[] = []
  for (const [key, group] of byMemberDate) {
    if (group.length < 2) continue
    group.sort((a, b) =>
      a.timestampStart! < b.timestampStart! ? -1 : a.timestampStart! > b.timestampStart! ? 1 : 0,
    )
    const busy = busyByMemberDate.get(key)
    const extraCoverage = extraCoverageByMemberDate.get(key)
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1]
      const curr = group[i]
      const seconds = gapBetweenRows(prev.timestampEnd!, curr.timestampStart!, curr.timestampEnd!, busy)
      if (Number.isNaN(seconds) || seconds < NOTIFICATION_GAP_THRESHOLD_SECONDS) continue
      const from = prev.timestampEnd!
      // Fin de la ventana: en el caso lote (OVERLAP real, `curr.start <
      // prev.finish`) el gap real va del finish anterior al finish actual; con
      // `curr.start === prev.finish` (filas que se tocan) el `to` es el propio
      // inicio → ventana de ancho cero. MISMA regla que `buildGapDetails`.
      const to =
        secondsOfDay(curr.timestampStart!) >= secondsOfDay(prev.timestampEnd!)
          ? curr.timestampStart!
          : curr.timestampEnd!
      // Cobertura cross-fuente: la persona trabajaba en otra iniciativa
      // durante la ventana → cambio, no bache (tracker inteligente).
      if (extraCoverage && extraCoverage.length > 0) {
        const fromSec = secondsOfDay(from)
        const toSec = secondsOfDay(to)
        if (
          Number.isFinite(fromSec) &&
          Number.isFinite(toSec) &&
          isCoveredByWindows(fromSec, toSec, extraCoverage)
        ) {
          continue
        }
      }
      const [memberId, date] = key.split("|")
      signals.push({ memberId, date, from, to, seconds, kind: "inter" })
    }
  }
  return dedupeGapSignals(signals)
}

/**
 * Baches INTRA-tarea (señales de notificación) del modelo
 * bache-overtime-in-tarea 2026-09-30. Por fila DEDUPEDA product-aware: `net =
 * effectiveGapSeconds(fila)` (almuerzo/reuniones restados) y `remanente =
 * net − M` (`classifyIntraRowNet`): `<= 0` ignorado; `0 < rem < 600` cortito
 * (va a los buckets de exceso, NUNCA alerta); `rem ≥ 600` BACHE. SOLO el bache
 * emite señal, y su `seconds` es el REMANENTE (`net − M`).
 *
 * UMBRAL DE NOTIFICACIÓN: el MISMO que el inter
 * (`NOTIFICATION_GAP_THRESHOLD_SECONDS`, 10 min) aplicado al remanente — inter
 * e intra alertan idéntico (spec 2026-09-30; antes el intra tenía un piso
 * propio de 15 min). El DM de Slack (15 min) lo decide el caller con el mismo
 * `SLACK_BACHE_MIN_SECONDS` para ambos tipos.
 *
 * `extraCoverageByMemberDate` excluye las filas cubiertas por trabajo en OTRA
 * fuente (la persona siguió trabajando en otra iniciativa: cambio, no bache),
 * misma regla y misma unidad que `computeSheetGaps`. `maxToleranceSeconds`
 * ausente → M = 180 (M6), sin migración.
 */
export function computeIntraTaskGaps(
  allRows: TaskSheetRow[],
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]> = new Map(),
  extraCoverageByMemberDate: ReadonlyMap<string, ReadonlyArray<CoverageWindowSec>> = new Map(),
  maxToleranceSeconds: number = INTRA_OVERTIME_DEFAULT_TOLERANCE_SECONDS,
): SheetGapSignal[] {
  const tolerance = resolveIntraToleranceSeconds(maxToleranceSeconds)
  const byKey = new Map<string, TaskSheetRow[]>()
  for (const row of allRows) {
    if (!row.timestampStart || !row.timestampEnd) continue
    const key = `${row.memberId}|${row.date}`
    const list = byKey.get(key)
    if (list) list.push(row)
    else byKey.set(key, [row])
  }

  const signals: SheetGapSignal[] = []
  for (const [key, rows] of byKey) {
    const [memberId, date] = key.split("|")
    const busy = busyByMemberDate.get(key) ?? []
    const extraCoverage = extraCoverageByMemberDate.get(key)
    for (const row of dedupeIdenticalRowSpans(rows)) {
      const from = row.timestampStart!
      const to = row.timestampEnd!
      const net = effectiveGapSeconds(from, to, busy)
      if (!Number.isFinite(net)) continue
      if (classifyIntraRowNet(net, tolerance) !== "bache") continue
      // El remanente (bache) es el aporte; su umbral de notificación es el
      // MISMO que el del inter (10 min in-app).
      const seconds = Math.max(0, Math.round(net - tolerance))
      if (seconds < NOTIFICATION_GAP_THRESHOLD_SECONDS) continue
      if (extraCoverage && extraCoverage.length > 0) {
        const fromSec = secondsOfDay(from)
        const toSec = secondsOfDay(to)
        if (
          Number.isFinite(fromSec) &&
          Number.isFinite(toSec) &&
          isCoveredByWindows(fromSec, toSec, extraCoverage)
        ) {
          continue
        }
      }
      signals.push({ memberId, date, from, to, seconds, kind: "intra" })
    }
  }
  return dedupeGapSignals(signals)
}

/**
 * Detecta baches ≥ 10 min post-sync (entre tareas Y dentro de una misma tarea,
 * modelo bache-overtime-in-tarea 2026-09-30) y notifica al supervisor dueño
 * del miembro (fallback: el owner del member) + la PM (scoping D5 — un gap de
 * otra célula sería ruido). Watermark `gap:{taskId}:{memberId}:{date}:{fromTs}`
 * (intra: `…:intra:{fromTs}`) con fromTs = el inicio de la ventana: estable
 * entre syncs porque las rows son inmutables → dedupe (un segundo sync no
 * re-notifica). Best-effort: un fallo aquí jamás rompe el sync.
 *
 * CONTRATO COMPARTIDO (paridad alerta ↔ timeline):
 * - INTER: la ventana y los segundos salen del MISMO extractor canónico
 *   (`buildGapDetails`, inter ≥ umbral).
 * - INTRA: el valor es el del MODELO (`computeIntraTaskGaps` → remanente
 *   `net − M` de una fila), el mismo que la timeline unificada emite como gap
 *   `kind: "self"` y que la cejilla de pausas cuenta.
 * La cobertura usa el MISMO predicado en cada tipo (`unionCoverNames` para el
 * inter, `isCoveredByWindows` sobre `externalCoverageToSec` para el intra —
 * el veredicto del header). La alerta NO filtra por justificación (dispara en
 * el sync, antes de que un humano justifique): es el único grado de libertad
 * deliberado y no cambia los NÚMEROS (segundos/ventana).
 */
export async function detectSheetGaps(
  task: Task,
  allRows: TaskSheetRow[],
  extraCoverageByMemberDate: ReadonlyMap<string, ReadonlyArray<ExternalWorkInterval>> = new Map(),
): Promise<void> {
  try {
    if (!notificationsEnabled()) return
    const busyByMemberDate = await buildBusyIndex(allRows)
    // Misma UNIDAD que la timeline/overview (`buildGapDetails`, el extractor
    // canónico): huecos INTER ≥ umbral. Los spans intra-tarea del span de UNA
    // fila no salen de acá (el extractor los descarta): viajan por
    // `computeIntraTaskGaps` con el remanente del modelo.
    const gapsByMemberDate = buildGapDetails(
      allRows,
      NOTIFICATION_GAP_THRESHOLD_SECONDS,
      busyByMemberDate,
      Infinity,
      0,
    )
    // Contexto propio del día (ms) para el predicado compartido de cobertura.
    const ownMsByKey = new Map<string, Array<{ startMs: number; endMs: number }>>()
    for (const row of allRows) {
      if (!row.timestampStart || !row.timestampEnd) continue
      const range = parseSheetRangeMs(row.timestampStart, row.timestampEnd)
      if (!range) continue
      const key = `${row.memberId}|${row.date}`
      const list = ownMsByKey.get(key)
      if (list) list.push({ startMs: range.startMs, endMs: range.endMs })
      else ownMsByKey.set(key, [{ startMs: range.startMs, endMs: range.endMs }])
    }
    const signals: SheetGapSignal[] = []
    for (const [memberId, byDate] of gapsByMemberDate) {
      for (const [date, gaps] of byDate) {
        const cover = extraCoverageByMemberDate.get(`${memberId}|${date}`)
        for (const gap of gaps) {
          if (!(gap.seconds >= NOTIFICATION_GAP_THRESHOLD_SECONDS)) continue
          // Predicado ÚNICO (`unionCoverNames`, el mismo de timeline/overview/
          // diálogo/reporte): un hueco que la reconciliación ya explica como
          // cambio de iniciativa NO alerta (exacto O ventana display truncada).
          if (cover && cover.length > 0) {
            const fromMs = parseSheetTimestampMs(gap.from)
            const toMs = parseSheetTimestampMs(gap.to)
            if (
              fromMs !== null &&
              toMs !== null &&
              unionCoverNames(fromMs, toMs, cover, ownMsByKey.get(`${memberId}|${date}`) ?? []).length > 0
            ) {
              continue
            }
          }
          signals.push({ memberId, date, from: gap.from, to: gap.to, seconds: gap.seconds, kind: "inter" })
        }
      }
    }
    // INTRA (modelo 2026-09-30): remanente `net − M` de cada fila ≥ 10 min,
    // con el MISMO umbral que el inter. La cobertura usa el veredicto del
    // header (`isCoveredByWindows` sobre las ventanas en segundos del día).
    signals.push(
      ...computeIntraTaskGaps(
        allRows,
        busyByMemberDate,
        externalCoverageToSec(extraCoverageByMemberDate),
        task.maxGapToleranceSeconds,
      ),
    )
    if (signals.length === 0) return
    const members = await listMembersGlobalWithPerson()
    const byId = new Map(members.map((m) => [m.id, m]))

    let notified = 0
    for (const signal of signals) {
      // Solo gaps de HOY (ART). detectSheetGaps relee rows acumuladas desde
      // SYNC_FROM_DATE (incluye días pasados); el watermark evita re-notificar
      // el mismo gap pero NO la PRIMERA notificación de una fecha vieja — eso
      // producía un flood de históricos en el primer sync post-deploy.
      if (signal.date !== todayISO()) continue
      const member = byId.get(signal.memberId)
      const ownerIds: string[] = []
      const supervisors = member?.celula ? await listSupervisorsByCelula(member.celula) : []
      if (supervisors.length > 0) {
        ownerIds.push(...supervisors.map((s) => s.id))
      } else if (member) {
        ownerIds.push(member.userId)
      }
      if (ownerIds.length === 0) continue
      const targets: NotificationTarget[] = ownerIds.map((userId) => ({ userId }))
      targets.push({ role: "pm" })
      const created = await notify({
        type: "gap",
        severity: "warning",
        // Watermark por VENTANA + tipo: una ventana intra y una inter con el
        // mismo `from` (fila que arranca donde terminó la anterior) jamás se
        // pisan en el dedupe.
        uniqueKey:
          signal.kind === "intra"
            ? `gap:${task.id}:${signal.memberId}:${signal.date}:intra:${signal.from}`
            : `gap:${task.id}:${signal.memberId}:${signal.date}:${signal.from}`,
        metadata: {
          taskTitle: task.title,
          memberName: member?.displayName ?? member?.name ?? "Miembro",
          celula: member?.celula ?? null,
          seconds: signal.seconds,
          from: signal.from,
          to: signal.to,
          date: signal.date,
          kind: signal.kind,
        },
        targets,
      })
      if (created > 0) notified += 1
      // Slack: bache CERRADO ≥ 15 min (cualquier tipo: inter o intra) al
      // supervisor de la célula, SOLO cuando la señal es nueva (created > 0 =
      // el dedupe in-app lo acaba de materializar; un re-sync no re-manda).
      // Un bache entre 10 y 20 min queda solo en la campanita in-app. Llegó al
      // server la fila → ahi recién sale el reporte exacto. Copy por tipo:
      // "en una misma tarea" (intra) vs "entre tareas" (inter), con hora de
      // inicio y fin. Solo supervisores con email cargado en /profile; el
      // PM no recibe DMs.
      if (created > 0 && signal.seconds >= SLACK_BACHE_MIN_SECONDS) {
        const token = process.env.SLACK_BOT_TOKEN?.trim()
        const supervisors = member?.celula ? await listSupervisorsByCelula(member.celula) : []
        const emails = supervisors.map((s) => s.slackEmail).filter((email): email is string => Boolean(email && email.trim()))
        if (token && emails.length > 0) {
          const name = member?.displayName ?? member?.name ?? "Miembro"
          await sendSlackDm(
            token,
            emails,
            buildClosedBacheMessage(name, signal.seconds, task.title, signal.from.slice(11, 16), signal.to.slice(11, 16), signal.kind),
          )
        }
      }
    }
    // Observabilidad (2026-10-30): el detector era mudo y no se podía
    // distinguir "no había baches" de "se rompió".
    console.log(
      `[sheet-gaps] task=${task.id} senales=${signals.length} notificados=${notified}`,
    )
  } catch {
    // Fire-and-forget: la detección nunca rompe el sync.
  }
}

/**
 * Señal de sync-error: SOLO en la transición vacío → seteado (el previo de
 * `lastSyncError` venía vacío). Fallos repetidos ya en estado error no
 * re-notifican. Targets: creador de la iniciativa + PM (scoping D5).
 * Best-effort.
 */
export async function detectSyncError(
  task: Task,
  previousError: string | null | undefined,
  message: string,
): Promise<void> {
  try {
    if (!notificationsEnabled()) return
    if (previousError) return // ya estaba en estado error → no re-notificar
    await notify({
      type: "sync-error",
      severity: "warning",
      uniqueKey: `sync-error:${task.id}:${new Date().toISOString()}`,
      metadata: { taskTitle: task.title, error: message, hour: toArgTime(new Date()) },
      targets: [{ userId: task.createdBy }, { role: "pm" }],
    })
  } catch {
    // Fire-and-forget.
  }
}

export type ElapsedAccum = {
  sumElapsed: number
  minElapsed: number
  maxElapsed: number
  countWithElapsed: number
}

function accumulateElapsed(map: Map<string, ElapsedAccum>, key: string, elapsed: number): void {
  let acc = map.get(key)
  if (!acc) {
    acc = { sumElapsed: 0, minElapsed: elapsed, maxElapsed: elapsed, countWithElapsed: 0 }
    map.set(key, acc)
  }
  acc.sumElapsed += elapsed
  if (elapsed < acc.minElapsed) acc.minElapsed = elapsed
  if (elapsed > acc.maxElapsed) acc.maxElapsed = elapsed
  acc.countWithElapsed += 1
}

function timeStats(acc: ElapsedAccum | undefined) {
  if (!acc || acc.countWithElapsed === 0) return undefined
  return {
    avgElapsedSeconds: Math.round(acc.sumElapsed / acc.countWithElapsed),
    minElapsedSeconds: acc.minElapsed,
    maxElapsedSeconds: acc.maxElapsed,
    rowsWithElapsed: acc.countWithElapsed,
  }
}

export type TaskSyncSummary = {
  taskId: string
  totalRows: number
  countedRows: number
  unmatchedUsers: Record<string, number>
  /**
   * Conteos por resultado. En modo COMBINAR la clave es el valor compuesto
   * crudo (ej. "match+not_found"), que no está en SheetResult — por eso las
   * claves son string y no SheetResult.
   */
  byResult: Record<string, number>
  byMember: Record<string, { done: number; found: number; hardMatch: number; softMatch: number; notFound: number; noMatch: number; other: number }>
  /**
   * Links auto-created by this run (normalized sheet_user → member in the
   * creator's celula). Persisted in task_sheet_members, visible/editable.
   */
  autoMatchedLinks: number
  /** Advertencia no fatal (ej. la planilla no tenía filas contables). */
  warning?: string
  /** Iniciativa archivada: el sync no corrió (guard de archivo). */
  skipped?: boolean
}

const emptyResultCounts = (): Record<string, number> => ({
  done: 0,
  found: 0,
  hard_match: 0,
  soft_match: 0,
  not_found: 0,
  no_match: 0,
  other: 0,
})

function emptyMemberCounts() {
  return { done: 0, found: 0, hardMatch: 0, softMatch: 0, notFound: 0, noMatch: 0, other: 0 }
}

/**
 * Auto-match: traduce un usuario de la planilla SIN alias manual a un
 * miembro, scoped por la célula del creador de la tarea.
 *
 *   1. normaliza el sheet_user → canonical de persona (mismo algoritmo que
 *      el backfill: fuente única de verdad)
 *   2. busca el member con person_id = canonical en TODAS las células
 *      (tareas generales: la planilla une a todos los supervisores)
 *   3. EXACTAMENTE 1 → devuelve el miembro; 0 o >1 → undefined (unmatched,
 *      resolución manual).
 *
 * Homonym-safe por construcción: los homónimos de la MISMA célula tienen
 * person_id NULL (invariante de la migración 027), así que nunca son
 * candidatos; un mismo canonical en varias células (homónimos entre
 * células o una persona en dos rosters) resulta ambiguo → no auto-match.
 */
async function autoMatchSheetUser(sheetUser: string): Promise<StoredMember | undefined> {
  const canonical = normalizePersonName(sheetUser)
  if (!canonical) return undefined
  return getMemberByPersonGlobal(canonical)
}

/** sha256 hex del CSV crudo — identidad barata de "la hoja cambió". */
function sheetCsvHash(csv: string): string {
  return createHash("sha256").update(csv, "utf8").digest("hex")
}

/**
 * Pre-resolución batch del auto-match (CAPA 1): UNA sola query IN para
 * todos los usuarios del CSV sin alias manual, en vez de un SELECT por
 * canonical (~50 por sync por tarea). Siembra el `autoMatchCache` de la
 * corrida con la MISMA regla que el path por fila (exactamente 1 member
 * global → link; 0 o >1 → null, resolución manual).
 *
 * Devuelve `hasNewLink`: true cuando algún usuario sin alias resuelve a un
 * miembro — eso es un input nuevo (p. ej. un alta que desambiguó un
 * homónimo) y el sync debe correr COMPLETO (insertar sus filas), aunque el
 * CSV sea idéntico.
 */
async function preloadAutoMatch(
  users: Set<string>,
  autoMatchCache: Map<string, string | null>,
): Promise<{ hasNewLink: boolean }> {
  const canonicals = new Map<string, string>()
  for (const user of users) {
    const canonical = normalizePersonName(user)
    if (!canonical || autoMatchCache.has(canonical)) continue
    if (!canonicals.has(canonical)) canonicals.set(canonical, user)
  }
  if (canonicals.size === 0) return { hasNewLink: false }
  const members = await listMembersByPersonIds([...canonicals.keys()])
  const byPerson = new Map<string, StoredMember[]>()
  for (const member of members) {
    if (!member.personId) continue
    const list = byPerson.get(member.personId)
    if (list) list.push(member)
    else byPerson.set(member.personId, [member])
  }
  let hasNewLink = false
  for (const canonical of canonicals.keys()) {
    const matches = byPerson.get(canonical) ?? []
    const memberId = matches.length === 1 ? matches[0].id : null
    autoMatchCache.set(canonical, memberId)
    if (memberId) hasNewLink = true
  }
  return { hasNewLink }
}

/**
 * Cobertura externa por (miembro, fecha) para el writer (2026-09-16, hacia
 * adelante): ventanas de TRABAJO en OTRA tarea de planilla o en una iniciativa
 * de plataforma. Misma semántica que el overview de baches (overlap estricto de
 * interiores, sin prorrateo, nombres deduplicados) — la regla vive en
 * `externalCoverNames` (dominio), acá solo se junta la evidencia.
 *
 * Costo acotado a las fechas afectadas: 1 query por fecha
 * (`listSheetRowsByMembersAndDate`, ya indexada) + 1 query por fecha de
 * entregas Supabase (con una sola pasada de matches) + los títulos de las
 * tareas que cubren (1 query, solo si hace falta). Nunca un escaneo completo.
 */
async function loadSheetCoverageByMemberDate(
  taskId: string,
  affectedDates: string[],
  rows: TaskSheetRow[],
): Promise<Map<string, ReadonlyArray<ExternalWorkInterval>>> {
  return loadSheetCoverageForMembers(
    taskId,
    [...new Set(rows.map((row) => row.memberId))],
    affectedDates,
  )
}

/**
 * Cobertura externa por (miembro, fecha) para LECTURAS (vista de planilla y
 * diálogo PM): misma evidencia y misma regla que el writer
 * (`loadSheetCoverageByMemberDate`), pero scoping por miembros explícitos en
 * vez de filas — el render no siempre tiene las filas a mano. Sin cobertura
 * el detalle serviría huecos sin marcar mientras el stat ya los excluye.
 */
export async function loadSheetCoverageForMembers(
  taskId: string,
  memberIds: string[],
  affectedDates: string[],
  knownRoster?: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>,
): Promise<Map<string, ReadonlyArray<ExternalWorkInterval>>> {
  const out = new Map<string, ExternalWorkInterval[]>()
  if (affectedDates.length === 0 || memberIds.length === 0) return out

  // 1) Otras tareas de planilla: filas de esos miembros en esas fechas.
  // Batch M6 (2026-09-16): UNA query `date IN + member IN` en vez de N × día.
  const otherRows: TaskSheetRow[] = []
  const uniqCoverageDates = [...new Set(affectedDates)]
  if (uniqCoverageDates.length > 0) {
    const dayRows = await listSheetRowsByMembersAndDates(memberIds, uniqCoverageDates)
    for (const row of dayRows) if (row.taskId !== taskId) otherRows.push(row)
  }
  if (otherRows.length > 0) {
    // Nombre visible de la tarea que cubre (mismo criterio que el overview:
    // título de la tarea de planilla).
    const titleByTaskId = new Map<string, string>()
    for (const other of await listTasks()) titleByTaskId.set(other.id, other.title)
    for (const row of otherRows) {
      const range = parseSheetRangeMs(row.timestampStart, row.timestampEnd)
      if (!range) continue
      const key = `${row.memberId}|${row.date}`
      const list = out.get(key) ?? []
      list.push({
        startMs: range.startMs,
        endMs: range.endMs,
        initiativeName: titleByTaskId.get(row.taskId) ?? row.taskId,
      })
      out.set(key, list)
    }
  }

  // 2) Plataforma: entregas de esas personas en esas fechas (cualquier schema).
  const roster = knownRoster ?? await listMembersGlobalWithPerson()
  const personIdByMember = new Map(roster.map((member) => [member.id, member.personId]))
  const memberIdSet = new Set(memberIds)
  const personIds = new Set(
    roster
      .filter((member) => memberIdSet.has(member.id) && member.personId)
      .map((member) => member.personId as string),
  )
  if (personIds.size > 0) {
    const byDate = await loadSupabaseWorkByPersonByDates(affectedDates, personIds)
    for (const memberId of memberIds) {
      const personId = personIdByMember.get(memberId)
      if (!personId) continue
      for (const [date, byPerson] of byDate) {
        const intervals = byPerson.get(personId)
        if (!intervals || intervals.length === 0) continue
        const key = `${memberId}|${date}`
        const list = out.get(key) ?? []
        list.push(...intervals)
        out.set(key, list)
      }
    }
  }
  return out
}

/**
 * Separa los gaps que pisan cobertura externa de los que sobreviven, marcando
 * los primeros con los nombres de lo que los cubre (misma regla del dominio,
 * sin prorrateo: cualquier solape descarta el tramo entero). El orden original
 * se preserva en `gaps`; `survivors` es lo único que suma a los totales y lo
 * único que puede consumir el permitido flexible.
 *
 * Exported for the sheet aggregated report (`sheet-range-report` service):
 * same marking, no second math.
 */
export function markCoveredGaps<T extends { from: string; to: string; seconds: number }>(
  gaps: ReadonlyArray<T>,
  coverage: ReadonlyArray<ExternalWorkInterval> | undefined,
): { gaps: Array<T & { coveredBy?: string[] }>; survivors: T[] } {
  const survivors: T[] = []
  const out: Array<T & { coveredBy?: string[] }> = []
  for (const gap of gaps) {
    const names = sheetCoverNames(gap.from, gap.to, coverage)
    if (names.length > 0) {
      out.push({ ...gap, coveredBy: names })
      continue
    }
    survivors.push(gap)
    out.push(gap)
  }
  return { gaps: out, survivors }
}

/**
 * Nombres de las iniciativas que cubren [from, to] (wall-clock de planilla).
 * Usa la MISMA regla del dominio (`externalCoverNames`); [] cuando no hay
 * cobertura o el timestamp no parsea.
 */
function sheetCoverNames(
  from: string,
  to: string,
  coverage: ReadonlyArray<ExternalWorkInterval> | undefined,
): string[] {
  if (!coverage || coverage.length === 0) return []
  const fromMs = parseSheetTimestampMs(from)
  const toMs = parseSheetTimestampMs(to)
  if (fromMs === null || toMs === null) return []
  return externalCoverNames(fromMs, toMs, coverage)
}

/**
 * Cobertura externa (ms UTC) → ventanas en segundos ART para los detectores
 * (`computeSheetGaps`/`computeIntraTaskGaps` vía `isCoveredByWindows`) y para
 * el veredicto INTRA del header y del diálogo PM (`getBacheWindowsCore`), que
 * lo reusa para no calcular un segundo veredicto de cobertura.
 * Misma conversión que el overview (`msToArtDaySeconds`, ver
 * `buildSupabaseBaches`): ms UTC → wall ART, nunca segundos UTC. La regla de
 * overlap sigue siendo la estricta de interiores (`isCoveredByWindows`,
 * espejo de `intervalsOverlapMs` del dominio: el borde tocado no cubre).
 * Los idle-spans ya vienen filtrados por `loadSupabaseWorkByPersonByDates`
 * ("inactividad probada no cubre").
 */
export function externalCoverageToSec(
  coverage: ReadonlyMap<string, ReadonlyArray<ExternalWorkInterval>>,
): Map<string, CoverageWindowSec[]> {
  const out = new Map<string, CoverageWindowSec[]>()
  for (const [key, intervals] of coverage) {
    const windows: CoverageWindowSec[] = []
    for (const interval of intervals) {
      const startSec = msToArtDaySeconds(interval.startMs)
      const endSec = msToArtDaySeconds(interval.endMs)
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue
      windows.push({ startSec, endSec })
    }
    if (windows.length > 0) out.set(key, windows)
  }
  return out
}

/**
 * Tramos netos (post-pausas y post-reuniones) por (miembro, fecha) del modelo
 * baches-overtime-in-tarea 2026-09-30 — modelo "cortito" del exceso de planilla:
 * - INTER cortito: huecos entre filas con `M < G < 600` (net post-pausas). El
 *   aporte es el `G` COMPLETO (la tolerancia NO se resta; ver
 *   `accumulateCortitoBucketsByMemberDate`). `G <= M` es transición normal y
 *   `G >= 600` es bache: ninguno entra a esta lista.
 * - INTRA cortito: remanente `net − M` de cada fila dedupeda product-aware con
 *   `0 < net − M < 600` (`buildIntraExcessRanges`, tramos vía
 *   `intraRemainderRanges`). `net − M >= 600` es bache (no entra).
 * R4: un inter que pisa la ventana de un intra-bache padre se excluye (esos
 * minutos ya se cuentan como bache). El gate por hueco ≥ 10 min del acumulador
 * cortito queda como segunda red.
 */
export function buildExcessRangesByMemberDate(
  gapsByMemberDate: ReadonlyMap<string, ReadonlyMap<string, readonly TaskGapDetail[]>>,
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]>,
  maxToleranceSeconds: number,
  intraRangesByMemberDate?: ReadonlyMap<string, ReadonlyMap<string, readonly ExcessGapRange[]>>,
  intraBacheWindowsByMemberDate?: ReadonlyMap<string, ReadonlyArray<CoverageWindowSec>>,
): Map<string, Map<string, ExcessGapRange[]>> {
  const tolerance = resolveIntraToleranceSeconds(maxToleranceSeconds)
  const out = new Map<string, Map<string, ExcessGapRange[]>>()
  for (const [memberId, byDate] of gapsByMemberDate) {
    for (const [date, gaps] of byDate) {
      const busy = busyByMemberDate.get(`${memberId}|${date}`) ?? []
      const intraWindows = intraBacheWindowsByMemberDate?.get(`${memberId}|${date}`) ?? []
      const ranges: ExcessGapRange[] = []
      for (const gap of gaps) {
        const fromSec = secondsOfDay(gap.from)
        const toSec = secondsOfDay(gap.to)
        if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) continue
        // Cortito INTER: M < G < 600 (el resto es transición normal o bache).
        if (gap.seconds <= tolerance || gap.seconds >= BACHE_MIN_SECONDS) continue
        // R4 parent gate: el inter que pisa un intra-bache padre ya es bache.
        if (intraWindows.length > 0 && isCoveredByWindows(fromSec, toSec, intraWindows)) continue
        ranges.push({
          fromSec,
          toSec,
          netSeconds: gap.seconds,
          ranges: netRangesOfGapSec(fromSec, toSec, busy),
        })
      }
      if (ranges.length === 0) continue
      let byDateOut = out.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        out.set(memberId, byDateOut)
      }
      byDateOut.set(date, ranges)
    }
  }
  // Merge intra cortito (mismas unidades, mismo acumulador cortito downstream).
  if (intraRangesByMemberDate) {
    for (const [memberId, byDate] of intraRangesByMemberDate) {
      for (const [date, ranges] of byDate) {
        if (ranges.length === 0) continue
        let byDateOut = out.get(memberId)
        if (!byDateOut) {
          byDateOut = new Map()
          out.set(memberId, byDateOut)
        }
        const prev = byDateOut.get(date) ?? []
        byDateOut.set(date, [...prev, ...ranges])
      }
    }
  }
  return out
}

/**
 * Persiste los buckets de exceso de planilla (082) de las fechas
 * re-sincronizadas — MISMOS huecos, partición y cobertura cross-task que el
 * overview (fuente única vía `buildExcessRangesByMemberDate` +
 * `accumulateCortitoBucketsByMemberDate`, modelo baches-overtime-in-tarea
 * 2026-09-30: INTRA `net−M` + INTER `G` completos). Reemplaza por (task,
 * fecha): una fecha que quedó sin exceso borra su bucket viejo. Best-effort: lo
 * envuelve el caller.
 */
async function persistSheetExcessBuckets(
  task: Task,
  rows: TaskSheetRow[],
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]>,
  coverageByMemberDate: ReadonlyMap<string, ReadonlyArray<ExternalWorkInterval>>,
  bucketDates: string[],
): Promise<void> {
  if (bucketDates.length === 0) return
  const tolerance = resolveIntraToleranceSeconds(task.maxGapToleranceSeconds)
  const gapsByMemberDate = buildGapDetails(rows, 0, busyByMemberDate, Infinity, 0)
  const intraRanges = buildIntraExcessRanges(rows, tolerance, busyByMemberDate)
  const intraBaches = buildIntraBacheDetails(rows, tolerance, busyByMemberDate)
  const intraWindows = intraBacheWindowsByMemberDate(intraBaches)
  const rangesByMemberDate = buildExcessRangesByMemberDate(
    gapsByMemberDate,
    busyByMemberDate,
    tolerance,
    intraRanges,
    intraWindows,
  )
  const coverageSec = externalCoverageToSec(coverageByMemberDate)
  const excessByMemberDate = accumulateCortitoBucketsByMemberDate(rangesByMemberDate, {
    // Sin piso M: los rangos llegan pre-clasificados (inter + remanente intra).
    isCovered: (memberId, date, fromSec, toSec) => {
      const intra = intraWindows.get(`${memberId}|${date}`) ?? []
      if (intra.length > 0 && isCoveredByWindows(fromSec, toSec, intra)) return true
      const windows = coverageSec.get(`${memberId}|${date}`)
      return !!windows && windows.length > 0 && isCoveredByWindows(fromSec, toSec, windows)
    },
  })
  const inputs: UpsertGapExcessBucketInput[] = []
  for (const [memberId, byDate] of excessByMemberDate) {
    for (const [date, buckets] of byDate) {
      for (const bucket of buckets) {
        if (bucket.excessSeconds <= 0) continue
        inputs.push({
          scopeKey: gapExcessScopeKey({ memberId }),
          taskId: task.id,
          bucketDate: date,
          period: bucket.period,
          excessSeconds: bucket.excessSeconds,
        })
      }
    }
  }
  await replaceGapExcessBucketsForTaskDates(task.id, bucketDates, inputs)
}

/** Canonical writer gap fold, reused for read validation (INTER + INTRA). */
export function computeSheetStatGaps(
  task: Pick<Task, "maxGapToleranceSeconds">,
  allRows: TaskSheetRow[],
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]> = new Map(),
  coverageByMemberDate: ReadonlyMap<string, ReadonlyArray<ExternalWorkInterval>> = new Map(),
) {
  // Gaps desde las rows acumuladas (mismo algoritmo que el sync: ordenar
  // por timestamp_start, gap entre consecutivas, excluir almuerzo y gaps
  // bajo el umbral). La primera fila del día ya está en BD (no se borra),
  // así que coverage_start es la primera fila con timestamp.
  type GapAccum = {
    totalGapSeconds: number
    maxGapSeconds: number
    gapCount: number
    coverageStart: string
    coverageEnd: string
    /** Ventana de cada gap (fin→inicio, o finish→finish en lote). */
    gaps: Array<{ from: string; to: string; seconds: number }>
  }
  const gapByKey = new Map<string, GapAccum>()

  const rowsByMemberDate = new Map<string, TaskSheetRow[]>()
  for (const row of allRows) {
    const k = `${row.memberId}|${row.date}`
    let arr = rowsByMemberDate.get(k)
    if (!arr) {
      arr = []
      rowsByMemberDate.set(k, arr)
    }
    arr.push(row)
  }

  for (const [k, groupRows] of rowsByMemberDate) {
    const timed = groupRows.filter((r) => r.timestampStart && r.timestampEnd)
    if (timed.length === 0) continue
    timed.sort((a, b) => (a.timestampStart! < b.timestampStart! ? -1 : a.timestampStart! > b.timestampStart! ? 1 : 0))

    const first = timed[0]
    const coverageStart = first.timestampStart!
    const busy = busyByMemberDate.get(k)
    // Baches INTRA-tarea del modelo baches-overtime-in-tarea 2026-09-30:
    // D=fin−inicio NETO de pausas/reuniones (effectiveGapSeconds);
    // remanente = net − M (M = task.maxGapToleranceSeconds, M6=180, sin
    // migración). remanente ≤ 0 → ignorado; 0 < remanente < 600 → cortito (va
    // a los buckets de exceso, no a stats de bache); remanente ≥ 600 → BACHE
    // (seconds = remanente). Almuerzo/breaks/reuniones intactos. Filas
    // dedupedas product-aware (mismo producto + span idéntico = una).
    const intraTolerance = resolveIntraToleranceSeconds(task.maxGapToleranceSeconds)
    const dedupedTimed = dedupeIdenticalRowSpans(timed)
    const intraGaps: Array<{ from: string; to: string; seconds: number }> = []
    for (const row of dedupedTimed) {
      if (!row.timestampStart || !row.timestampEnd) continue
      const net = effectiveGapSeconds(row.timestampStart, row.timestampEnd, busy)
      if (!Number.isFinite(net)) continue
      if (classifyIntraRowNet(net, intraTolerance) !== "bache") continue
      const seconds = Math.max(0, Math.round(net - intraTolerance))
      if (seconds <= 0) continue
      intraGaps.push({ from: row.timestampStart, to: row.timestampEnd, seconds })
    }
    const intraTotal = intraGaps.reduce((sum, gap) => sum + gap.seconds, 0)
    const intraMax = intraGaps.reduce((max, gap) => Math.max(max, gap.seconds), 0)

    if (dedupedTimed.length < 2) {
      // Una sola fila dedupeda: la cobertura igual (start=end de esa fila), y
      // los únicos baches posibles son los intra-tarea de esa fila. Dedupe
      // por ventana: una copia mismo-producto no suma doble (productos
      // distintos con el mismo span se conservaron como filas separadas).
      const uniqueSingle = new Map<string, { from: string; to: string; seconds: number }>()
      for (const gap of intraGaps) uniqueSingle.set(`${gap.from}|${gap.to}`, gap)
      // Cobertura: tramo cubierto = no es bache, no suma.
      const coverage = coverageByMemberDate.get(k)
      const marked = markCoveredGaps([...uniqueSingle.values()], coverage)
      let singleTotal = 0
      let singleMax = 0
      for (const gap of marked.survivors) {
        singleTotal += gap.seconds
        if (gap.seconds > singleMax) singleMax = gap.seconds
      }
      gapByKey.set(k, {
        totalGapSeconds: singleTotal,
        maxGapSeconds: singleMax,
        gapCount: marked.survivors.length,
        coverageStart,
        coverageEnd: dedupedTimed[0].timestampEnd!,
        gaps: marked.gaps,
      })
      continue
    }

    let totalGap = 0
    let maxGap = 0
    let gapCount = 0
    const gaps: Array<{ from: string; to: string; seconds: number }> = []
    // coverageEnd = fin de la ÚLTIMA fila con timestamp del día (NO solo
    // el de gaps contados): si la persona trabajó seguido (gaps < umbral)
    // el día entero, el span de la timeline debe cubrir toda la jornada —
    // si no, la barra mide contra un span roto y los segmentos quedan
    // aplastados (ej: intra-tarea de 72 min → "todo rojo").
    let coverageEnd = dedupedTimed[0].timestampEnd!
    for (const row of dedupedTimed) {
      if (row.timestampEnd! > coverageEnd) coverageEnd = row.timestampEnd!
    }
    // Inter G=next.start−prev.finish sobre filas dedupedas product-aware.
    for (let i = 1; i < dedupedTimed.length; i++) {
      const prev = dedupedTimed[i - 1]
      const curr = dedupedTimed[i]
      const gapSec = gapBetweenRows(prev.timestampEnd!, curr.timestampStart!, curr.timestampEnd!, busy)
      // Piso GLOBAL de 10 min (regla de negocio, lib/domain/baches): los
      // gaps de 2-3 min son ritmo normal de trabajo. R1.3 (rework-baches
      // T6.4): `gap_threshold_seconds` quedó DEPRECADO y ya no eleva el piso
      // — el writer debe dar el MISMO conjunto de baches que el overview.
      if (Number.isNaN(gapSec) || gapSec < BACHE_MIN_SECONDS) continue
      totalGap += gapSec
      if (gapSec > maxGap) maxGap = gapSec
      gapCount += 1
      // Fin de la ventana: en el caso lote (OVERLAP real, `curr.start <
      // prev.finish`) el gap real va del finish anterior al finish actual; con
      // `curr.start === prev.finish` (filas que se tocan) el `to` es el propio
      // inicio → ventana de ancho cero. MISMA regla que `buildGapDetails`.
      const to =
        secondsOfDay(curr.timestampStart!) >= secondsOfDay(prev.timestampEnd!)
          ? curr.timestampStart!
          : curr.timestampEnd!
      gaps.push({ from: prev.timestampEnd!, to, seconds: gapSec })
    }
    // Los intra-tarea cuentan en los mismos totales (misma moneda).
    totalGap += intraTotal
    if (intraMax > maxGap) maxGap = intraMax
    gapCount += intraGaps.length
    gaps.push(...intraGaps)
    // Dedupe por ventana (misma from|to): una copia duplicada del origen
    // jamás suma dos veces el mismo bache en stats/windows.
    const uniqueGaps = new Map<string, { from: string; to: string; seconds: number }>()
    for (const gap of gaps) uniqueGaps.set(`${gap.from}|${gap.to}`, gap)
    // Cobertura (2026-09-16): el tramo cubierto por otra tarea/
    // iniciativa no suma a total/máximo/conteo; queda listado con sus nombres
    // para que la UI lo rotule.
    const marked = markCoveredGaps([...uniqueGaps.values()], coverageByMemberDate.get(k))
    totalGap = 0
    maxGap = 0
    for (const gap of marked.survivors) {
      totalGap += gap.seconds
      if (gap.seconds > maxGap) maxGap = gap.seconds
    }
    gapCount = marked.survivors.length
    gapByKey.set(k, { totalGapSeconds: totalGap, maxGapSeconds: maxGap, gapCount, coverageStart, coverageEnd, gaps: marked.gaps })
  }

  return gapByKey
}

/** Compare the SAME uncapped writer totals, never the INTER-only UI list. */
export function findStaleSheetStatDates(
  expected: ReturnType<typeof computeSheetStatGaps>,
  stats: TaskDayStat[],
  memberIds: ReadonlySet<string>,
): string[] {
  const stored = new Map(stats.filter((stat) => stat.result === "done" && memberIds.has(stat.memberId))
    .map((stat) => [`${stat.memberId}|${stat.date}`, stat]))
  const stale = new Set<string>()
  const keys = new Set([...expected.keys(), ...stored.keys()])
  for (const key of keys) {
    const separator = key.lastIndexOf("|")
    if (!memberIds.has(key.slice(0, separator))) continue
    const fresh = expected.get(key)
    const old = stored.get(key)
    if (!old && !(fresh?.gapCount)) continue
    if ((old?.totalGapSeconds ?? 0) !== (fresh?.totalGapSeconds ?? 0) ||
        (old?.maxGapSeconds ?? 0) !== (fresh?.maxGapSeconds ?? 0) ||
        (old?.gapCount ?? 0) !== (fresh?.gapCount ?? 0)) stale.add(key.slice(separator + 1))
  }
  return [...stale].sort()
}

/**
 * Recalcula stats SOLO de las fechas dadas, leyendo desde la BD ACUMULADA
 * (no del CSV) — la misma matemática que el sync: conteos por
 * (miembro, fecha, resultado) + agregado "done", elapsed, gaps con los
 * mismos umbrales/ventanas (piso global BACHE_MIN_SECONDS, M de la tarea para
 * el remanente intra `net − M`, almuerzo/reuniones) y
 * detección post-sync (detectSheetGaps, best-effort). La usan el sync CSV y
 * el push de Apps Script (POST /api/ingest/sheets): mismos umbrales,
 * mismas ventanas, mismo resultado.
 *
 * Régimen 2026-09-23 (decisión del usuario, HACIA ADELANTE sin backfill):
 * el `totalGapSeconds` que se persiste usa breaks FIJOS (11:00–11:15 /
 * 16:00–16:15, vía `effectiveGapSeconds` → splitter canónico). Las filas de
 * fechas que nunca se re-sincronizan conservan la matemática que tenían;
 * cada fecha que el sync/push vuelve a tocar se reescribe con la regla fija.
 *
 * Precondición: las filas ya están insertadas (insertSheetRows). No estampa
 * last_synced_at ni invalida caches — lo hace el caller.
 */
export async function recomputeTaskSheetDates(
  task: Task,
  affectedDates: string[],
  /**
   * Sello ISO que el caller va a estampar en `tasks.last_synced_at` (mismo
   * string): el payload derivado queda con ESE sello para que el render no lo
   * considere viejo por milisegundos de diferencia. Ausente = `ahora`.
   *
   * `skipAggregates`: el saneado en LECTURA (`healStaleGapDetailDates`) llama
   * a este writer para reescribir stats viejos, pero NO debe refrescar los
   * agregados derivados (buckets de exceso + métricas de planilla): son
   * writes de writer/worker, nunca de render (T6.4).
   * `skipNotifications`: maintenance repairs must not emit sync events.
   * Normal CSV/push/meeting recomputes preserve notification behavior.
   */
  opts?: { syncStamp?: string; skipAggregates?: boolean; skipNotifications?: boolean },
): Promise<void> {
  const taskId = task.id
  const keyOf = (memberId: string, date: string, result: SheetResult) => `${memberId}|${date}|${result}`
  const allRows = await listSheetRowsByDates(taskId, affectedDates)

  // Reuniones de Google Calendar de los miembros/fechas afectadas: se
  // restan del gap (una reunión no es tiempo muerto). 1 query extra.
  const busyByMemberDate = await buildBusyIndex(allRows)

  // Cobertura externa (2026-09-16, hacia adelante): un hueco con trabajo en OTRA
  // tarea de planilla o en una iniciativa de plataforma NO es bache. Se aplica
  // solo a las fechas afectadas: lo que no se re-sincroniza queda con la
  // matemática que tenía.
  const coverageByMemberDate = await loadSheetCoverageByMemberDate(taskId, affectedDates, allRows)

  const dbCounts = new Map<string, number>()
  const dbElapsed = new Map<string, ElapsedAccum>()
  for (const row of allRows) {
    const result = row.result as SheetResult
    const key = keyOf(row.memberId, row.date, result)
    dbCounts.set(key, (dbCounts.get(key) ?? 0) + 1)
    if (row.timestampStart && row.timestampEnd && row.elapsedSeconds !== null) {
      accumulateElapsed(dbElapsed, key, row.elapsedSeconds)
      // La fila ya es `done`: per-result y virtual son la MISMA clave — sin
      // este guard se acumularía dos veces (sum y rowsWithElapsed ×2; el avg
      // zafaba solo porque ambos se duplicaban). Visible en Shipping, donde
      // TODAS las filas son done.
      const doneKey = keyOf(row.memberId, row.date, "done")
      if (doneKey !== key) accumulateElapsed(dbElapsed, doneKey, row.elapsedSeconds)
    }
  }

  const gapByKey = computeSheetStatGaps(task, allRows, busyByMemberDate, coverageByMemberDate)

  // Aggregate (memberId, date) totals for the "done" virtual stat.
  const dateTotals = new Map<string, number>()
  for (const [key, count] of dbCounts) {
    const [memberId, date] = key.split("|")
    const dateKey = `${memberId}|${date}`
    dateTotals.set(dateKey, (dateTotals.get(dateKey) ?? 0) + count)
  }

  // Upsert per-result + agregado "done" en UN batch (mismo orden que los
  // 2 loops originales: per-result primero, "done" después pisa — mismo
  // resultado, 1 roundtrip por chunk de 500 en vez de 1 por stat).
  // Upsert per-result stats (desde la BD acumulada de las fechas tocadas).
  const dayStatInputs: Array<{
    taskId: string
    memberId: string
    date: string
    result: string
    count: number
    timeStats?: { avgElapsedSeconds: number | null; minElapsedSeconds: number | null; maxElapsedSeconds: number | null; rowsWithElapsed: number }
    gapStats?: { totalGapSeconds: number; maxGapSeconds: number; gapCount: number; coverageStart: string | null; coverageEnd: string | null; gapWindowsJson?: string | null }
  }> = []
  for (const [key, count] of dbCounts) {
    const [memberId, date, result] = key.split("|")
    dayStatInputs.push({ taskId, memberId, date, result, count, timeStats: timeStats(dbElapsed.get(key)) })
  }

  // Upsert aggregate "done" rows (so UI tabs and goals see real totals).
  for (const [dateKey, total] of dateTotals) {
    const [memberId, date] = dateKey.split("|")
    const doneKey = keyOf(memberId, date, "done")
    const gapKey = `${memberId}|${date}`
    const gap = gapByKey.get(gapKey)
    dayStatInputs.push({
      taskId,
      memberId,
      date,
      result: "done",
      count: total,
      timeStats: timeStats(dbElapsed.get(doneKey)),
      gapStats: gap
        ? {
            totalGapSeconds: gap.totalGapSeconds,
            maxGapSeconds: gap.maxGapSeconds,
            gapCount: gap.gapCount,
            coverageStart: gap.coverageStart,
            coverageEnd: gap.coverageEnd,
            gapWindowsJson: JSON.stringify(gap.gaps),
          }
        : undefined,
    })
  }
  await upsertDayStatsBatch(dayStatInputs)

  // (No hay zero-out: los stats son acumulados e inmutables — nunca se
  // borran buckets porque reflejan lo visto, no lo que la hoja muestra.)

  // Agregados derivados del writer (rework-baches T6.4): el writer es el ÚNICO
  // punto de stats (CSV, push/ingest, recompute por reuniones), así que acá se
  // persisten los buckets de exceso de planilla (082) y se refrescan las
  // métricas de planilla (084 / O4). Best-effort: un fallo jamás rompe el sync
  // (el overview recalcula el exceso en vivo y las métricas se recomputan).
  if (!opts?.skipAggregates) {
    try {
      await persistSheetExcessBuckets(task, allRows, busyByMemberDate, coverageByMemberDate, affectedDates)
    } catch {
      // Best-effort by design.
    }
    try {
      await refreshSheetInitiativeMetrics(task)
    } catch {
      // Best-effort by design.
    }
    // Uniones por día/iniciativa/usuario (106): el writer único mantiene el
    // "bruto efectivo" que /analytics lee sin escanear filas.
    try {
      await replaceSheetUserDayTime(
        taskId,
        affectedDates,
        foldSheetUserDayUnion(
          allRows.map((row) => ({
            taskId,
            memberId: row.memberId,
            date: row.date,
            timestampStart: row.timestampStart,
            timestampEnd: row.timestampEnd,
            elapsedSeconds: row.elapsedSeconds,
          })),
        ),
      )
    } catch {
      // Best-effort by design.
    }
  }

  // Payload derivado persistido (Etapa 2): se mergean SOLO las fechas
  // afectadas (las filas ya están en memoria + los stats recién leídos por
  // fecha) para que la vista no vuelva a escanear las filas de la tarea.
  // Best-effort: nunca rompe el sync.
  await refreshTaskSheetDerivedPayload(
    task,
    affectedDates,
    allRows,
    busyByMemberDate,
    opts?.syncStamp ?? new Date().toISOString(),
    coverageByMemberDate,
  )

  // Post-sync: gaps > 15 min sobre las filas de las fechas afectadas.
  // Sin filas nuevas no hay señales nuevas (el watermark dedupe), así que
  // la detección vive dentro de este bloque. Fire-and-forget: un fallo
  // jamás rompe el sync. La detección reuse la MISMA cobertura externa del
  // writer (otra tarea de planilla u otra iniciativa de plataforma): el hueco
  // cubierto es cambio de iniciativa, no bache (mismo predicado `unionCoverNames`
  // que la timeline/overview). Se pasa la cobertura en ms (no `...ToSec`) para
  // que el predicado compartido evalúe los mismos rangos que el resto.
  try {
    if (!opts?.skipNotifications) await detectSheetGaps(task, allRows, coverageByMemberDate)
  } catch {
    // Best-effort by design.
  }
}

/**
 * Recompute forzado por reuniones nuevas (tick 20min 2026-09-16): el
 * short-circuit por `sheetCsvHash` saltea el recompute cuando el CSV no
 * cambió — pero una reunión nueva de Calendar SÍ cambia el neto (la reunión
 * no viene en el CSV, vive en `person_meetings`). Cuando el refresh de
 * meetings trae eventos nuevos para ciertas personas, se reescriben los
 * stats de ESA fecha para las tareas con filas de esos miembros, aunque el
 * CSV esté idéntico. Scoped por fecha + miembros (nunca full): 1 query
 * cross-task para ubicar (tarea, fecha) + 1 recompute por tarea afectada.
 * Best-effort por tarea: un fallo no frena al resto ni rompe el tick.
 */
export async function recomputeForMeetingChanges(
  personIds: string[],
  dateArt: string,
): Promise<{ tasks: number; recomputed: number }> {
  if (personIds.length === 0 || !dateArt) return { tasks: 0, recomputed: 0 }
  const roster = await listMembersGlobalWithPerson()
  const wanted = new Set(personIds)
  const memberIds = roster.filter((m) => m.personId && wanted.has(m.personId)).map((m) => m.id)
  if (memberIds.length === 0) return { tasks: 0, recomputed: 0 }
  const rows = await listSheetRowsByMembersAndDate(memberIds, dateArt)
  const taskIds = [...new Set(rows.map((r) => r.taskId))]
  if (taskIds.length === 0) return { tasks: 0, recomputed: 0 }
  const tasks = await listTasks()
  const byId = new Map(tasks.map((t) => [t.id, t]))
  let recomputed = 0
  for (const taskId of taskIds) {
    const task = byId.get(taskId)
    if (!task) continue
    try {
      await recomputeTaskSheetDates(task, [dateArt])
      recomputed += 1
    } catch {
      // Best-effort por tarea.
    }
  }
  return { tasks: taskIds.length, recomputed }
}

/**
 * Pipeline completo de sync de una tarea con planilla vinculada: descarga →
 * parseo → traducción (alias manual gana; auto-match por persona/célula) →
 * agregado → upsert. Lo llaman el cron (todas las tareas), el alta/edición
 * de una tarea con URL de planilla y el botón "Sincronizar ahora". Si
 * falla, el mensaje se persiste en la tarea (`last_sync_error`) para que la
 * UI lo muestre; un sync exitoso lo limpia.
 * Un sync sin filas contadas no es un fallo: se devuelve en `warning`.
 * Con `tolerateError` el fallo NO se relanza: vuelve como `warning` — lo usa
 * el alta/edición de tareas, que no debe fallar si la planilla es inaccesible
 * (p.ej. privada: el push de Apps Script la lee desde adentro, el pull no).
 */
export async function syncTaskSheet(
  taskId: string,
  opts?: { forceRecomputeDates?: string[]; tolerateError?: boolean },
): Promise<TaskSyncSummary> {
  // Hoisted FUERA del try: necesitamos el estado previo (lastSyncError) para
  // la señal de sync-error (transición ok→error) y el task para el payload,
  // sin re-leer la tarea dentro del catch.
  const task = await getTaskById(taskId)
  if (!task) throw new Error("Tarea no encontrada.")
  // Iniciativa archivada: no se sincroniza (el cron la excluye por query;
  // este guard cubre el sync manual y cualquier carrera). El historial se
  // conserva intacto.
  if (task.archivedAt) {
    return {
      taskId,
      totalRows: 0,
      countedRows: 0,
      unmatchedUsers: {},
      byResult: emptyResultCounts(),
      byMember: {},
      autoMatchedLinks: 0,
      skipped: true,
    }
  }
  const previousSyncError = task.lastSyncError

  try {
    if (!task.sheetUrl) throw new Error("La tarea no tiene una hoja vinculada.")
    const exportUrl = toCsvExportUrl(task.sheetUrl)
    if (!exportUrl) throw new Error("La URL no es una planilla de Google Sheets válida.")

    const members = await listTaskSheetMembers(taskId)
    const aliasToMember = new Map(members.map((m) => [m.sheetUser.trim().toLowerCase(), m.memberId]))

    // Cache del auto-match por corrida: canonical → memberId. La hoja trae
    // ~9k filas para ~50 personas — sin cache serían 9k SELECTs por sync
    // (Turso free lo penaliza); con cache son ~50.
    const autoMatchCache = new Map<string, string | null>()

    const csv = await fetchSheetCsv(exportUrl, { taskId, taskTitle: task.title })
    // CAPA 1: identidad barata del contenido para el short-circuit del tick.
    const csvHash = sheetCsvHash(csv)
    const rows = parse(csv, {
      columns: true,
      trim: true,
      skip_empty_lines: true,
      skip_records_with_error: true,
      relax_column_count: true,
      bom: true,
    }) as Array<Record<string, string | undefined>>

    const summary: TaskSyncSummary = {
      taskId,
      totalRows: rows.length,
      countedRows: 0,
      unmatchedUsers: {},
      byResult: emptyResultCounts(),
      byMember: {},
      autoMatchedLinks: 0,
    }

    // Mapa de columnas por tarea (migración 048): cuando existe, los roles se
    // resuelven contra las columnas REALES de la hoja en vez de los aliases
    // legacy. Los roles requeridos (usuario/fecha/al menos un resultado) se
    // validan antes de procesar filas: si faltan, el sync falla con un error
    // claro que se persiste en last_sync_error.
    const columnMap = parseSheetColumnMap(task.sheetColumnMap)
    if (columnMap) {
      // Hoja vacía → no hay headers que verificar (el warning de filas vacías
      // ya cubre ese caso; acá solo se valida contra headers reales).
      const csvHeaders = rows.length > 0 ? Object.keys(rows[0]) : undefined
      assertMappedRequiredColumns(columnMap, csvHeaders, isShippingTask(task))
    }

    // CAPA 1: pre-resolución batch del auto-match — UNA query IN para todos
    // los usuarios del CSV sin alias manual (siembra el autoMatchCache que
    // el loop consulta primero; el fallback por fila queda como red de
    // seguridad). `hasNewLink` delata inputs nuevos con CSV idéntico (un
    // alta que desambiguó un homónimo): en ese caso NO vale el short-circuit
    // porque esas filas deben insertarse.
    const unknownUsers = new Set<string>()
    for (const row of rows) {
      const lowerKeys = lowerKeyMap(row)
      const user = columnMap
        ? cellFromColumn(lowerKeys, columnMap.user)
        : cellFromMap(lowerKeys, ...USER_ALIASES)
      if (user && !aliasToMember.has(user.toLowerCase())) unknownUsers.add(user)
    }
    const { hasNewLink } = await preloadAutoMatch(unknownUsers, autoMatchCache)
    const forceFull = (opts?.forceRecomputeDates?.length ?? 0) > 0
    const csvUnchanged =
      !forceFull && task.sheetCsvHash != null && task.sheetCsvHash === csvHash && !hasNewLink

    // Individual rows to persist (for gap calculation and detail views).
    type SheetRowInput = {
      memberId: string
      date: string
      /** Resultado clasificado, o el compuesto crudo del modo COMBINAR (ej. "match+not_found"). */
      result: string
      timestampStart: string | null
      timestampEnd: string | null
      elapsedSeconds: number | null
      sortOrder: number
      /** Decisiones de la planilla 1688 (soft_match / no_match). */
      detailJson: string | null
      offeringAttValorDecision: string | null
      rivalAttValorDecision: string | null
      /** GLOBAL_USER_PRODUCT_ID del origen (dedupe de duplicados). */
      productId: string | null
    }
    const sheetRowsToInsert: SheetRowInput[] = []

    // Motivos de descarte por fila (para el warning diagnóstico cuando el
    // sync no cuenta nada): el mensaje genérico no ayuda a configurar la
    // planilla — este desglose sí (miembros, estado, fecha, corte, resultados).
    const skipReasons = {
      noUser: 0,
      unmatched: 0,
      status: 0,
      combineEmpty: 0,
      date: 0,
      cutoff: 0,
      omitted: 0,
      productDup: 0,
    }
    const unmatchedExamples: string[] = []
    /**
     * Duplicados del ORIGEN por GLOBAL_USER_PRODUCT_ID: el CSV exporta la
     * MISMA fila física dos veces (mismo producto, misma ventana, difieren
     * solo en posición). "Solo se trabaja con un solo id": el segundo
     * REGISTRO con el mismo (member, date, product_id) se ignora entero.
     * Vive a nivel de REGISTRO (no de fila insertada) porque Price
     * Validation genera N resultados del MISMO producto desde UNA fila —
     * esos N sí cuentan.
     *
     * EXCEPCIÓN M6 (isPerSiteCounting): la clave suma el site (SIT_SITE_ID)
     * → member|date|productId|site. Cada site del mismo producto cuenta
     * independiente (omitted no cuenta pero tampoco bloquea al otro site).
     */
    const seenProducts = new Set<string>()
    const perSiteCounting = isPerSiteCounting(task)
    // Shipping (título "Shipping"): sin columna de resultados — cada fila con
    // IS_COMPLETED verdadero cuenta como `done`. Resto: false → loop idéntico.
    const shipping = isShippingTask(task)
    /** Primer valor crudo de fecha inválida (para el diagnóstico). */
    let invalidDateExample: string | undefined

    let sortOrder = 0
    for (const row of rows) {
      sortOrder += 1
      // Índice case-insensitive de la fila: se construye UNA vez y lo usan
      // todas las resoluciones (aliases legacy o columnas del mapa).
      const lower = lowerKeyMap(row)
      const user = columnMap ? cellFromColumn(lower, columnMap.user) : cellFromMap(lower, ...USER_ALIASES)
      if (!user) {
        skipReasons.noUser += 1
        continue
      }
      // Alias manual (trim + lowercase) siempre gana; si no hay, auto-match
      // por persona global (todas las células). El link auto-creado se
      // persiste (visible/editable en la UI) y se cachea para esta corrida.
      let memberId = aliasToMember.get(user.toLowerCase())
      if (!memberId) {
        // Cache por corrida: la misma persona aparece en cientos de filas.
        const canonical = normalizePersonName(user)
        let cached = canonical ? autoMatchCache.get(canonical) : undefined
        if (cached === undefined) {
          const auto = canonical ? await autoMatchSheetUser(user) : undefined
          cached = auto?.id ?? null
          if (canonical) autoMatchCache.set(canonical, cached)
        }
        if (cached) {
          memberId = cached
          aliasToMember.set(user.toLowerCase(), memberId)
          await upsertTaskSheetMember(taskId, memberId, user)
          summary.autoMatchedLinks += 1
        }
      }
      if (!memberId) {
        skipReasons.unmatched += 1
        if (unmatchedExamples.length < 3 && !unmatchedExamples.includes(user)) unmatchedExamples.push(user)
        summary.unmatchedUsers[user] = (summary.unmatchedUsers[user] ?? 0) + 1
        continue
      }
      // Gate de estado + modo de resultado:
      // - Modo COMBINAR (combineResults): cada fila cuenta UNA vez con el
      //   valor compuesto crudo de TODAS las columnas de resultado (join "+"
      //   lowercase, en orden de mapa, ej. "match+not_found") y el gate de
      //   estado clásico aplica cuando la columna de estado está mapeada
      //   (ausente → todas las filas cuentan — espejo del clásico).
      // - Con mapa: results.length > 1 → multi-site genérico (cada columna de
      //   resultado cuenta INDEPENDIENTE, sin gate de estado — espejo del modo
      //   PRICE_SITES actual); 1 resultado → modo clásico con gate SOLO si la
      //   columna de estado está mapeada (ausente → todas las filas cuentan).
      // - Legacy: PRICE_SITES (3 columnas RESULTADO_*) → multi-site; el resto
      //   exige status done/completed.
      let multiResults: Array<SheetResult | "omitted"> | null = null
      let statusValue = ""
      let classicGate = true
      // Valor compuesto del modo COMBINAR: null = fila descartada (todas las
      // columnas de resultado vacías o alguna clasificada "omitted").
      let combineResult: string | null = null
      if (shipping) {
        // Shipping: gate de estado = IS_COMPLETED truthy (mapeado o alias
        // legacy); vacío/falsy = skip silencioso como el gate clásico. Sin
        // modos multi/combine: el resultado se fija en "done" abajo, sin
        // pasar por `classifyResult`.
        statusValue = columnMap
          ? cellFromColumn(lower, columnMap.status)
          : cellFromMap(lower, ...STATUS_ALIASES)
        if (!isCompletedTruthy(statusValue)) {
          skipReasons.status += 1
          continue
        }
        multiResults = null
        classicGate = false
      } else if (columnMap) {
        if (columnMap.combineResults === true) {
          multiResults = null
          statusValue = cellFromColumn(lower, columnMap.status).toLowerCase()
          classicGate = columnMap.status !== null
          const rawValues = columnMap.results.map((col) => cellFromColumn(lower, col))
          const anyOmitted = rawValues.some((value) => classifyResult(value) === "omitted")
          if (rawValues.some((value) => value !== "") && !anyOmitted) {
            combineResult = rawValues
              .filter((value) => value !== "")
              .map((value) => value.toLowerCase())
              .join("+")
          }
        } else {
          if (columnMap.results.length > 1) {
            const values = columnMap.results.map((col) => cellFromColumn(lower, col))
            if (!values.every((v) => v === "")) multiResults = values.map((v) => classifyResult(v))
          }
          statusValue = cellFromColumn(lower, columnMap.status).toLowerCase()
          classicGate = columnMap.results.length === 1 && columnMap.status !== null
        }
      } else {
        multiResults = multiSiteResults(row)
        statusValue = cellFromMap(lower, ...STATUS_ALIASES).toLowerCase()
        classicGate = multiResults === null
      }
      // M6 usa "done"; 1688 (tageo de productos) usa "Completed".
      if (classicGate && statusValue !== "done" && statusValue !== "completed") {
        skipReasons.status += 1
        continue
      }
      // Modo COMBINAR: sin valor compuesto (todas las columnas vacías o alguna
      // con valor "omitted") la fila se descarta entera — espejo del multi-site.
      // Shipping no usa modos de resultado (siempre "done"): el gate no aplica.
      if (!shipping && columnMap?.combineResults === true && combineResult === null) {
        skipReasons.combineEmpty += 1
        continue
      }
      // Ventana de Shipping (hora sola anclada a Fecha, par same-day con
      // START mandando): se calcula acá porque la fecha deriva de ella.
      let shipStart: string | null = null
      let shipEnd: string | null = null
      let date: string | null
      if (shipping) {
        const rawFecha = columnMap
          ? cellFromColumn(lower, columnMap.date)
          : cellFromMap(lower, ...DATE_ALIASES)
        const shipWindow = shippingWindow(
          rawFecha,
          columnMap ? cellFromColumn(lower, columnMap.timestampStart) : cellFromMap(lower, ...TIMESTAMP_START_ALIASES),
          columnMap ? cellFromColumn(lower, columnMap.timestampEnd) : cellFromMap(lower, ...TIMESTAMP_END_ALIASES),
        )
        if (!shipWindow) {
          skipReasons.date += 1
          if (invalidDateExample === undefined) invalidDateExample = rawFecha
          continue
        }
        date = shipWindow.date
        shipStart = shipWindow.start
        shipEnd = shipWindow.end
      } else {
        date = normalizeDate(
          columnMap ? cellFromColumn(lower, columnMap.date) : cellFromMap(lower, ...DATE_ALIASES),
        )
      }
      if (!date || !isISODate(date)) {
        skipReasons.date += 1
        if (invalidDateExample === undefined) {
          invalidDateExample = columnMap
            ? cellFromColumn(lower, columnMap.date)
            : cellFromMap(lower, ...DATE_ALIASES)
        }
        continue
      }
      // Modelo inmutable: se procesan filas desde el corte en adelante
      // (13/08/2026). Las filas nuevas de días >= corte se insertan y sus
      // stats se recalculan desde la BD acumulada; lo anterior al corte no
      // se toca (histórico sellado).
      if (date < SYNC_FROM_DATE) {
        skipReasons.cutoff += 1
        continue
      }

      // Duplicado del origen: el MISMO producto ya procesado en esta corrida
      // (misma persona, misma fecha) → se ignora el segundo registro. El
      // dedupe por contenido de insertSheetRows es una red aparte; este gate
      // es el que cumple "solo se trabaja con un solo id". En M6
      // (isPerSiteCounting) la clave suma el site: mismo producto en otro
      // site SÍ cuenta. Regla product-aware 2026-09-30: producto trimmed
      // non-empty integra la clave, si no fallback span-only downstream
      // (`dedupeIdenticalRowSpans`); lot-batch con productos distintos se
      // conserva.
      const rawProductId = cellFromMap(lower, ...PRODUCT_ID_ALIASES) || null
      const productId = rawProductId?.trim() ? rawProductId.trim() : null
      if (productId) {
        const productKey = perSiteCounting
          ? `${memberId}|${date}|${productId}|${cellFromMap(lower, ...SITE_ALIASES)}`
          : `${memberId}|${date}|${productId}`
        if (seenProducts.has(productKey)) {
          skipReasons.productDup += 1
          continue
        }
        seenProducts.add(productKey)
      }

      // Resultados de la fila. Las planillas de PRICE VALIDATION tienen 3
      // columnas RESULTADO_* (Amazon/Temu/Falabella) y cada una cuenta como
      // un resultado INDEPENDIENTE para el usuario (2 found + 1 not_found =
      // 3). Las planillas clásicas (M6/1688) tienen 1 FINAL_RESULT por fila.
      // Con mapa por tarea: multi-resultado mapeado o la columna única del
      // rol result. Shipping no tiene columna de resultados: cada fila
      // trabajada es `done` directo, sin pasar por `classifyResult`.
      const results: string[] = shipping
        ? ["done"]
        : combineResult !== null
          ? [combineResult]
          : multiResults ??
            [classifyResult(columnMap ? cellFromColumn(lower, columnMap.results[0] ?? null) : cellFromMap(lower, ...RESULT_ALIASES))]
      let pushed = false
      let siteIndex = 0
      for (const result of results) {
        // Omitted rows are duplicates the platform skipped: they don't register
        // in the dashboard at all (no hard match, no done, no detail row).
        if (result === "omitted") {
          skipReasons.omitted += 1
          continue
        }
        summary.countedRows += 1
        // Clave compuesta del modo COMBINAR: no está pre-sembrada en
        // emptyResultCounts → inicializar antes de sumar.
        summary.byResult[result] = (summary.byResult[result] ?? 0) + 1
        let memberCounts = summary.byMember[memberId]
        if (!memberCounts) {
          memberCounts = emptyMemberCounts()
          summary.byMember[memberId] = memberCounts
        }
        if (result === "found") memberCounts.found += 1
        else if (result === "hard_match") memberCounts.hardMatch += 1
        else if (result === "soft_match") memberCounts.softMatch += 1
        else if (result === "not_found") memberCounts.notFound += 1
        else if (result === "no_match") memberCounts.noMatch += 1
        else memberCounts.other += 1
        memberCounts.done += 1

        // Elapsed time from the timestamp columns (TIMESTAMP_START/END, or
        // tag_dataset's Timestamp_Init/Timestamp_Finish).
        // The sheet already provides Argentina local time — no offset needed.
        const rawTimestampStart = columnMap
          ? cellFromColumn(lower, columnMap.timestampStart)
          : cellFromMap(lower, ...TIMESTAMP_START_ALIASES)
        const rawTimestampEnd = columnMap
          ? cellFromColumn(lower, columnMap.timestampEnd)
          : cellFromMap(lower, ...TIMESTAMP_END_ALIASES)
        // Shipping: la ventana ya viene combinada con Fecha ("YYYY-MM-DD
        // HH:MM:SS"); elapsed = inicio→fin calculado, con TIME_PER_TASK SOLO
        // como fallback cuando los timestamps faltan o no parsean (si tampoco
        // parsea, elapsed null — la fila igual cuenta como `done`).
        const timestampStart = shipping ? shipStart : normalizeTimestamp(rawTimestampStart, date)
        const timestampEnd = shipping ? shipEnd : normalizeTimestamp(rawTimestampEnd, date)
        // Elapsed is a difference — unaffected by the offset.
        const elapsed = shipping
          ? (parseElapsed(shipStart ?? undefined, shipEnd ?? undefined) ??
            parseDurationSeconds(cellFromMap(lower, ...TIME_SPENT_ALIASES)))
          : parseElapsed(rawTimestampStart, rawTimestampEnd)

        // En Price Validation la fila del CSV aporta 3 resultados con el
        // MISMO timestamp (la tarea se hizo una vez, se validó en 3 sites).
        // Se persisten 3 rows con sortOrder derivado (sortOrder*10+i) para
        // no chocar con el UNIQUE dedup y que los gaps/timeline no dupliquen
        // el trabajo (mismo start/end → gap 0).
        sheetRowsToInsert.push({
          memberId,
          date,
          result,
          timestampStart: timestampStart,
          timestampEnd: timestampEnd,
          elapsedSeconds: elapsed,
          sortOrder: sortOrder * 10 + siteIndex,
          detailJson: columnMap ? cellFromColumn(lower, columnMap.detail) || null : cellFromMap(lower, ...DETAIL_ALIASES) || null,
          offeringAttValorDecision: columnMap
            ? cellFromColumn(lower, columnMap.offeringAtt) || null
            : cellFromMap(lower, ...OFFERING_ALIASES) || null,
          rivalAttValorDecision: columnMap
            ? cellFromColumn(lower, columnMap.rivalAtt) || null
            : cellFromMap(lower, ...RIVAL_ALIASES) || null,
          // ID de producto del origen (GLOBAL_USER_PRODUCT_ID): dedupe de
          // duplicados — si el CSV trae la misma fila dos veces, la segunda
          // copia se ignora en insertSheetRows (mismo task/member/date/product).
          productId: cellFromMap(lower, ...PRODUCT_ID_ALIASES) || null,
        })
        pushed = true
        siteIndex += 1
      }
      if (!pushed) {
        // Sin resultados válidos (todos omitted) → esta fila no cuenta.
        continue
      }
    }

// Un sync que no cuenta nada es casi siempre un problema de configuración:
    // se avisa en la UI (warning) sin marcar la tarea como fallida. Con el
    // modelo inmutable, un sync sin filas nuevas es normal si la hoja se
    // reinició - solo avisamos cuando NO hay data acumulada desde el corte.
    if (summary.countedRows === 0 && sheetRowsToInsert.length === 0) {
      if (summary.totalRows === 0) {
        summary.warning =
          "La planilla no devolvió filas: comprueba que sea pública y tenga datos."
      } else {
        // Desglose de motivos: cada razón con su conteo (solo las no cero).
        const reasons: string[] = []
        if (skipReasons.noUser > 0) reasons.push(`${skipReasons.noUser} sin valor de usuario`)
        if (skipReasons.unmatched > 0) {
          const examples =
            unmatchedExamples.length > 0 ? ` (ej. ${unmatchedExamples.join(", ")})` : ""
          reasons.push(`${skipReasons.unmatched} sin miembro mapeado${examples}`)
        }
        if (skipReasons.status > 0)
          reasons.push(`${skipReasons.status} con estado distinto de 'done'/'Completed'`)
        if (skipReasons.combineEmpty > 0) reasons.push(`${skipReasons.combineEmpty} sin valor de resultado`)
        if (skipReasons.date > 0) {
          reasons.push(
            `${skipReasons.date} con fecha inválida${invalidDateExample ? ` (ej. "${invalidDateExample}")` : ""}`,
          )
        }
        if (skipReasons.cutoff > 0) reasons.push(`${skipReasons.cutoff} anteriores al corte`)
        if (skipReasons.omitted > 0) reasons.push(`${skipReasons.omitted} omitidas`)
        if (skipReasons.productDup > 0) reasons.push(`${skipReasons.productDup} duplicadas (mismo producto)`)
        summary.warning =
          reasons.length > 0
            ? `La planilla no tiene filas contadas (${summary.totalRows} filas). Motivos: ${reasons.join("; ")}.`
            : "La planilla no tiene filas contadas: comprueba que los miembros estén mapeados y que las filas tengan estado 'done'/'Completed'."
      }
    }

    // Persist individual rows — insert-only (modelo inmutable): las filas
    // NUNCA se borran; la BD acumula todo lo que la hoja mostró.
    //
    // CAPA 1 — short-circuit por hash: CSV idéntico + mismos inputs de
    // mapeo (sin links nuevos) ⇒ insertSheetRows no encontraría filas
    // nuevas y el gate de abajo saltearía el recompute igual que hoy. Se
    // saltean AMBOS SELECTs pesados (dedupe + recompute) y se devuelve el
    // resumen parseado — idéntico al no-op actual. El tick pasa a la tarea
    // ya leída + CSV (Sheets, no facturado) + 1 write (el sello, como hoy).
    // Cuando algo cambia, corre el path EXACTO de siempre.
    if (csvUnchanged) {
      const syncStamp = new Date().toISOString()
      // A no-op pull advances the operational timestamp but not derived input
      // freshness. Restamp the persisted payload without invalidating/rebuilding
      // it; this keeps its existing lastSyncedAt freshness gate satisfied.
      try {
        await touchTaskSheetDerivedComputedAt(taskId, task.sheetContentVersion ?? 0, syncStamp)
      } catch {
        // Derived data is best-effort; the next request can heal a stale/missing payload.
      }
      await setTaskLastSyncedAt(taskId, syncStamp)
      return summary
    }
    const { inserted, updated } = await insertSheetRows(taskId, sheetRowsToInsert)

    // ---------------------------------------------------------------------
    // Recalcular stats SOLO de las fechas que este sync pudo cambiar (las
    // del CSV procesado). Modelo inmutable: las filas nunca se borran, así
    // que un bucket (member, date, result) solo cambia cuando llegan filas
    // nuevas — los días sin filas nuevas ya están "sellados" y no se vuelven
    // a procesar. Si la hoja no cambió (0 insertadas y 0 actualizadas), se
    // salta TODO el recompute: el tick deja de reprocesar el histórico
    // completo y pasa a ser un no-op barato.
    //
    // El recompute sigue leyendo desde la BD ACUMULADA de esas fechas (no
    // del CSV), así que si la hoja se reinicia, el histórico sobrevive.
    // ---------------------------------------------------------------------
    const affectedDates = opts?.forceRecomputeDates?.length
      ? opts.forceRecomputeDates
      : [...new Set(sheetRowsToInsert.map((row) => row.date))].sort()

    if (affectedDates.length > 0 && (inserted > 0 || updated > 0 || (opts?.forceRecomputeDates?.length ?? 0) > 0)) {
      // Un solo sello para el recompute (payload derivado) y para
      // `last_synced_at`: así el render no ve el payload "viejo" por la
      // diferencia de milisegundos entre ambos writes.
      const syncStamp = new Date().toISOString()
      await recomputeTaskSheetDates(task, affectedDates, { syncStamp })
      await setTaskLastSyncedAt(taskId, syncStamp)
    } else {
      const syncStamp = new Date().toISOString()
      try {
        await touchTaskSheetDerivedComputedAt(taskId, task.sheetContentVersion ?? 0, syncStamp)
      } catch {
        // Duplicate-only sync does not change the derived output.
      }
      await setTaskLastSyncedAt(taskId, syncStamp)
    }
    // CAPA 1: corrida completa exitosa — estampar el hash para que el
    // próximo tick con el mismo CSV + mapeo sea un no-op barato. En error
    // no se estampa (el próximo tick reintenta completo).
    await setTaskSheetCsvHash(taskId, csvHash)
    // El sync mutó filas/stats: el cache de insumos derivados queda inválido.
    invalidateTaskSheetDerivedCache(taskId)

    return summary
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // El catch puede llegar tras inserts parciales: invalidar igual.
    invalidateTaskSheetDerivedCache(taskId)
    try {
      await setTaskSyncError(taskId, message)
    } catch {
      // Persistir el fallo no debe tapar el error original.
    }
    // Señal de sync-error: solo transición ok→error (internamente chequea el
    // previo). Best-effort: nunca tapa el error original que se relanza.
    try {
      await detectSyncError(task, previousSyncError, message)
    } catch {
      // Fire-and-forget.
    }
    // `tolerateError`: el alta/edición de una tarea NO debe fallar porque la
    // planilla sea inaccesible (p.ej. privada: el push de Apps Script la lee
    // desde adentro, pero el pull CSV del server no). El error ya quedó en
    // `last_sync_error`; acá se devuelve como warning para que la UI lo muestre
    // sin bloquear el guardado. El resto de callers sigue recibiendo el throw.
    if (opts?.tolerateError) {
      return {
        taskId,
        totalRows: 0,
        countedRows: 0,
        unmatchedUsers: {},
        byResult: emptyResultCounts(),
        byMember: {},
        autoMatchedLinks: 0,
        warning: message,
      }
    }
    throw error
  }
}

/** Cron path: sync de todas las tareas con planilla, recolectando resultados. */
export type TaskSheetSyncResult = { taskId: string; ok: boolean; skipped?: boolean; error?: string }

/**
 * Pull CSV desactivable por tarea (push-only M6, sin migración): cuando el id
 * de la tarea está en `SHEET_PULL_DISABLED_IDS` (coma-separado) o su título
 * exacto en `SHEET_PULL_DISABLED_TITLES`, el pull automático la saltea. Fuente
 * única: la usan `syncAllTaskSheets` (worker + cron fallback) y el alta/edición
 * de la tarea (una planilla push-only — hoja privada que sólo el push de Apps
 * Script puede leer — no debe dejar un error de sync pegado). El botón
 * "Sincronizar ahora" (`syncTaskSheet` directo) sigue IGNORÁNDOLA a propósito:
 * es el backfill explícito.
 */
function parseSheetPullDisabledList(value: string | undefined): string[] {
  if (!value) return []
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

export function isSheetPullDisabled(task: { id: string; title: string }): boolean {
  const ids = parseSheetPullDisabledList(process.env.SHEET_PULL_DISABLED_IDS)
  if (ids.includes(task.id.trim())) return true
  const titles = parseSheetPullDisabledList(process.env.SHEET_PULL_DISABLED_TITLES)
  if (titles.includes(task.title.trim())) return true
  return false
}

export async function syncAllTaskSheets(budget?: SyncJobBudget): Promise<TaskSheetSyncResult[]> {
  const tasks = await listAllTasksWithSheetUrl()
  // Con presupuesto: las más VIEJAS primero (`lastSyncedAt` ascendente, null =
  // nunca sincronizada primero) para que ninguna tarea quede sin atender nunca;
  // si siempre se procesaran las primeras N, la cola se moriría de hambre.
  // SIN presupuesto: `ordered` es el mismo array del repo — mismo orden y mismo
  // alcance que hoy, porque el orden por staleness se aplica SOLO con cupo.
  const ordered = budget
    ? [...tasks].sort((a, b) => {
        const ka = a.lastSyncedAt ?? ""
        const kb = b.lastSyncedAt ?? ""
        return ka < kb ? -1 : ka > kb ? 1 : 0
      })
    : tasks
  const results: TaskSheetSyncResult[] = []
  let synced = 0
  for (const task of ordered) {
    // Deadline/cupo ANTES de cada tarea. Sin presupuesto no corta nunca.
    if (budget && (synced >= budget.maxItems || Date.now() >= budget.deadlineAt)) break
    if (isSheetPullDisabled(task)) {
      console.log(`[task-sheets] pull deshabilitado (push) "${task.title}" (${task.id}) — skip`)
      results.push({ taskId: task.id, ok: true, skipped: true })
      continue
    }
    try {
      await syncTaskSheet(task.id)
      results.push({ taskId: task.id, ok: true })
      synced += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      synced += 1
      try {
        // syncTaskSheet ya persiste el error; esto cubre el caso raro en el
        // que esa escritura falla.
        await setTaskSyncError(task.id, message)
      } catch {
        // Una tarea fallida no debe frenar a las demás.
      }
      results.push({ taskId: task.id, ok: false, error: message })
    }
  }
  return results
}

// ---------------------------------------------------------------------------
// CRUD de tareas con hoja (validate + persist members + first sync)
// ---------------------------------------------------------------------------

export type TaskSheetInput = {
  sheetUrl?: string | null
  sheetMembers: Array<{ memberId: string; sheetUser: string }>
}

export function assertTaskSheetInput(input: TaskSheetInput): void {
  if (input.sheetUrl && !parseSheetUrl(input.sheetUrl)) {
    throw new Error("La URL no es una planilla de Google Sheets válida (docs.google.com/spreadsheets/d/...).")
  }
  if (input.sheetUrl && input.sheetMembers.length === 0) {
    throw new Error("Una tarea con hoja necesita al menos un miembro con su usuario en la planilla.")
  }
  for (const member of input.sheetMembers) {
    if (!member.sheetUser.trim()) throw new Error("Cada miembro necesita su usuario en la planilla.")
  }
}

// ---------------------------------------------------------------------------
// Vista de tarea con hoja
// ---------------------------------------------------------------------------

export type DayElapsed = {
  avgElapsedSeconds: number
  minElapsedSeconds: number
  maxElapsedSeconds: number
  rowsWithElapsed: number
}

/** Who is looking at a task: the viewer's role drives the roster filter. */
export type SheetViewer = {
  id: string
  role: UserRole
}

export type TaskSheetView = {
  task: Task
  members: Array<TaskSheetMember & { memberName: string; celula: string | null; picture?: string | null }>
  /** Conteos por miembro y fecha (todas las fechas, sin filtrar). */
  stats: Map<string, Map<string, Partial<Record<SheetResult, number>>>>
  /** Elapsed-time per (memberId, date) — only "done" rows with data. */
  elapsed: Map<string, Map<string, DayElapsed>>
  /** Gap stats per (memberId, date) — only "done" rows with gap data. */
  gaps: Map<string, Map<string, TaskDayStat>>
  /**
   * Gaps individuales por (memberId, date), ordenados DESC por duración.
   * Es la fuente del énfasis de gaps en el detalle por miembro (top 3 por día).
   */
  gapDetails: Map<string, Map<string, TaskGapDetail[]>>
  /**
   * Intensidad de trabajo por (memberId, date), precalculada en el server
   * (0–100). Solo para las claves con cobertura/gaps — las mismas que el
   * cliente consulta. Reemplaza embarcar `taskWindows` (una entrada por CADA
   * fila de la planilla, todo el histórico): el payload deja de escalar con
   * el volumen de la hoja y la hidratación deja de congelar la vista. Las
   * ventanas de la timeline se traen bajo demanda vía getTaskWindowsForDates.
   */
  intensity: Map<string, Map<string, number>>
  /**
   * Células presentes en el roster COMPLETO de la tarea (sin filtro de rol).
   * El supervisor la usa para elegir qué célula mirar — default: la suya.
   */
  celulas: string[]
  /**
   * Pausas contadas por (miembro, fecha) con el modelo NUEVO (rework-baches
   * 2026-09-24): solo gaps que aportan exceso (> tolerancia de la tarea,
   * < 10 min) + baches (>= 10 min, inter e intra); micros bajo tolerancia y
   * cubiertos afuera. Solo rama scoped (el fast path unscoped no tiene las
   * filas en memoria): ausente = headers legacy (bache-only).
   */
  pauseTotals?: Map<string, Map<string, SheetPauseTotals>>
  /**
   * Buckets canónicos de exceso por (miembro, fecha) (misma extracción,
   * partición y cobertura que el overview/writer: floor-0 + gate por hueco +
   * tope 1 h). Solo rama scoped; ausente = sin exceso.
   */
  excessBuckets?: Map<string, Map<string, ExcessBucket[]>>
  /**
   * Ventanas de bache SIN capar por (miembro, fecha), las CANÓNICAS del
   * modelo: huecos INTER descubiertos (>= 10 min) MÁS el bache INTRA
   * (`net − M >= 600`), ambos sin cobertura externa (un Covered va a switch).
   * Misma extracción que `gapDetails` pero sin el cap de 5 para que los
   * totales canónicos no subcuenten días con > 5 baches, y con el intra
   * adentro para que el reporte de /seguimiento (columna "Bache", stacked
   * "Trabajo vs baches", total del día y el PROMEDIO del badge de desvío)
   * no diverge del header de la hoja, la timeline ni el overview
   * (auditoría de promedios/badges 2026-09-30). Solo rama scoped.
   */
  bacheWindows?: Map<string, Map<string, TaskGapDetail[]>>
  /**
   * Ventanas INTRA de bache (span de la fila, segundos = remanente `net − M`)
   * por (miembro, fecha), con `coveredBy` cuando el switch las cubre. NO es lo
   * mismo que `bacheWindows` (esa lista MIXTA alimenta los totales canónicos
   * del reporte; esta es solo la porción intra): esto viaja para que el
   * header de planilla pueda descontar la justificación de una ventana intra —
   * que sí está en `pauseTotals.bacheSeconds` — con el mismo veredicto de
   * cobertura. Solo rama scoped; ausente = sin baches intra (el header no
   * resta nada de intra).
   */
  intraBacheWindows?: Map<string, Map<string, TaskGapDetail[]>>
  /**
   * Filas scoped ya cargadas (miembros visibles × rango) + cobertura usada
   * para marcarlas: las consume el reporte agregado de planilla
   * (`sheet-range-report`) SIN re-query (server-to-server, nunca al cliente).
   * Solo rama scoped.
   */
  reportRows?: TaskSheetRow[]
  reportCoverage?: Map<string, ReadonlyArray<ExternalWorkInterval>>
}

function statsToMatrix(stats: TaskDayStat[]): TaskSheetView["stats"] {
  const byMember = new Map<string, Map<string, Partial<Record<SheetResult, number>>>>()
  for (const stat of stats) {
    let byDate = byMember.get(stat.memberId)
    if (!byDate) {
      byDate = new Map()
      byMember.set(stat.memberId, byDate)
    }
    let day = byDate.get(stat.date)
    if (!day) {
      day = {}
      byDate.set(stat.date, day)
    }
    day[stat.result] = stat.count
  }
  return byMember
}

/**
 * Dedupe product-aware de filas con el MISMO span dentro de un grupo
 * (miembro, fecha) — baches-overtime-in-tarea 2026-09-30:
 * `MEMBER|DATE|PRODUCT|START|END` cuando el producto viene non-empty
 * (trimmeado), si no fallback span-only `START|END` (legacy D2, 2026-09-25).
 * El insumo de planilla puede repetir la misma fila física (id/site distinto)
 * y sin esto el span duplicado sumaría dos veces (decisión D2). Filas
 * lot-batch con productos DISTINTOS non-empty se conservan (no colapsan). No
 * toca el listado crudo de filas ni el conteo de tareas: solo el modelo de
 * pausas y las ventanas de trabajo.
 */
export function dedupeIdenticalRowSpans(rows: readonly TaskSheetRowSpan[]): TaskSheetRowSpan[] {
  const seen = new Set<string>()
  const out: TaskSheetRowSpan[] = []
  for (const row of rows) {
    const product = (row.productId ?? "").trim()
    const spanKey = `${row.timestampStart}|${row.timestampEnd}`
    const key = product ? `${row.memberId}|${row.date}|${product}|${spanKey}` : spanKey
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

/** M por defecto del modelo (M6 = 180) — definición ÚNICA en el dominio. */
export { INTRA_OVERTIME_DEFAULT_TOLERANCE_SECONDS }

/**
 * M del modelo (intra/inter) reusando `task.maxGapToleranceSeconds`, sin
 * migración ni columna nueva. Fallback 180 (M6) cuando la tarea no trae un M
 * válido. Lunch/break/meeting intactos (los restan `effectiveGapSeconds` /
 * `netRangesOfGapSec`).
 */
export function resolveIntraToleranceSeconds(maxGapToleranceSeconds?: number | null): number {
  return Number.isFinite(maxGapToleranceSeconds as number) && (maxGapToleranceSeconds as number) > 0
    ? (maxGapToleranceSeconds as number)
    : INTRA_OVERTIME_DEFAULT_TOLERANCE_SECONDS
}

/**
 * Clasifica el REMANENTE de una fila intra (baches-overtime-in-tarea 2026-09-30):
 * `net − M`, con `net` = duración neta de pausas/reuniones. `≤ 0` → ignored;
 * `> 0` y `< 600` → cortito (exceso por período); `≥ 600` → bache.
 *
 * NO se reusa `classifyPieceSeconds` (corta sobre la PIEZA, no sobre el
 * remanente): con M=180 el bache intra arranca en D=780, no en 600.
 */
export function classifyIntraRowNet(
  netSeconds: number,
  maxToleranceSeconds: number,
): "ignored" | "cortito" | "bache" {
  const tolerance = resolveIntraToleranceSeconds(maxToleranceSeconds)
  if (!Number.isFinite(netSeconds) || netSeconds <= tolerance) return "ignored"
  return netSeconds - tolerance >= BACHE_MIN_SECONDS ? "bache" : "cortito"
}

/**
 * Tramos netos del REMANENTE de una fila intra: los primeros M segundos netos
 * son trabajo; el resto (post-pausas/post-reuniones) es el remanente. El
 * trabajo se ubica al INICIO del net (criterio estable y documentado: el
 * remanente queda como cola) y su total es exactamente `net − M`. Devuelve los
 * tramos del remanente en segundos del día. Vacío si `net ≤ M`.
 */
function intraRemainderRanges(
  fromSec: number,
  toSec: number,
  busy: ReadonlyArray<BusyInterval>,
  tolerance: number,
): ExcessPiece[] {
  const netRanges = netRangesOfGapSec(fromSec, toSec, busy)
  const totalNet = netRanges.reduce((sum, range) => sum + (range.toSec - range.fromSec), 0)
  if (totalNet <= tolerance) return []
  let workLeft = tolerance
  const out: ExcessPiece[] = []
  for (const range of netRanges) {
    const length = range.toSec - range.fromSec
    if (workLeft >= length) {
      workLeft -= length
      continue
    }
    const start = range.fromSec + workLeft
    workLeft = 0
    if (range.toSec > start) out.push({ fromSec: start, toSec: range.toSec })
  }
  return out
}

/** Agrupa filas de span por (miembro|fecha), preservando el orden del insumo. */
function groupRowsByMemberDate(rows: readonly TaskSheetRowSpan[]): Map<string, TaskSheetRowSpan[]> {
  const byKey = new Map<string, TaskSheetRowSpan[]>()
  for (const row of rows) {
    if (!row.timestampStart || !row.timestampEnd) continue
    const key = `${row.memberId}|${row.date}`
    const group = byKey.get(key)
    if (group) group.push(row)
    else byKey.set(key, [row])
  }
  return byKey
}

/**
 * Baches intra (remanente `net − M >= 600` — con M=180 arranca en D=780) por
 * (miembro, fecha): segundos = remanente (`net − M`, redondeado). Corre sobre
 * filas dedupedas product-aware; la ventana from/to es el span de la fila (el
 * bache vive DENTRO de la fila).
 */
export function buildIntraBacheDetails(
  rows: readonly TaskSheetRowSpan[],
  maxToleranceSeconds: number,
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]> = new Map(),
): Map<string, Map<string, TaskGapDetail[]>> {
  const tolerance = resolveIntraToleranceSeconds(maxToleranceSeconds)
  const details = new Map<string, Map<string, TaskGapDetail[]>>()
  for (const [key, group] of groupRowsByMemberDate(rows)) {
    const [memberId, date] = key.split("|")
    const busy = busyByMemberDate.get(key) ?? []
    for (const row of dedupeIdenticalRowSpans(group)) {
      // La ventana que se muestra también respeta el corte: una fila 17:03→21:00
      // se lee 17:03→17:30 (y su remanente es el de esa franja, no la noche).
      const from = clipSheetStampToEngineDay(row.timestampStart!)
      const to = capSheetStampToEngineDay(row.timestampEnd!)
      if (!from || !to || secondsOfDay(to) <= secondsOfDay(from)) continue
      const net = effectiveGapSeconds(from, to, busy)
      if (classifyIntraRowNet(net, tolerance) !== "bache") continue
      const seconds = Math.max(0, Math.round(net - tolerance))
      if (seconds <= 0) continue
      let byDate = details.get(memberId)
      if (!byDate) {
        byDate = new Map()
        details.set(memberId, byDate)
      }
      const list = byDate.get(date) ?? []
      list.push({ from, to, seconds })
      byDate.set(date, list)
    }
  }
  return details
}

/**
 * Rangos intra CORTITO (`0 < net − M < 600`) por (miembro, fecha): tramos del
 * remanente (`intraRemainderRanges`). El aporte es el remanente completo
 * (`accumulateCortitoBucketsByMemberDate`); `net − M >= 600` es bache y no
 * entra. Mismo M, mismo walk de pausas/reuniones que el inter.
 */
export function buildIntraExcessRanges(
  rows: readonly TaskSheetRowSpan[],
  maxToleranceSeconds: number,
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]> = new Map(),
): Map<string, Map<string, ExcessGapRange[]>> {
  const tolerance = resolveIntraToleranceSeconds(maxToleranceSeconds)
  const out = new Map<string, Map<string, ExcessGapRange[]>>()
  for (const [key, group] of groupRowsByMemberDate(rows)) {
    const [memberId, date] = key.split("|")
    const busy = busyByMemberDate.get(key) ?? []
    for (const row of dedupeIdenticalRowSpans(group)) {
      const fromSecRaw = secondsOfDay(row.timestampStart!)
      const toSecRaw = secondsOfDay(row.timestampEnd!)
      if (!Number.isFinite(fromSecRaw) || !Number.isFinite(toSecRaw)) continue
      // Mismo corte de jornada que el resto del motor (17:30 ART).
      const clipped = clipSheetDaySeconds(fromSecRaw, toSecRaw)
      if (!clipped) continue
      const fromSec = clipped.fromSec
      const toSec = clipped.toSec
      const net = effectiveGapSeconds(row.timestampStart!, row.timestampEnd!, busy)
      if (!Number.isFinite(net)) continue
      if (classifyIntraRowNet(net, tolerance) !== "cortito") continue
      const remainder = Math.max(0, Math.round(net - tolerance))
      if (remainder <= 0) continue
      const ranges = intraRemainderRanges(fromSec, toSec, busy, tolerance)
      if (ranges.length === 0) continue
      let byDate = out.get(memberId)
      if (!byDate) {
        byDate = new Map()
        out.set(memberId, byDate)
      }
      const list = byDate.get(date) ?? []
      list.push({ fromSec, toSec, netSeconds: remainder, ranges })
      byDate.set(date, list)
    }
  }
  return out
}

/**
 * Ventanas intra-bache por `memberId|date` para el R4 parent gate (helper puro
 * del fold): de `buildIntraBacheDetails` a `CoverageWindowSec[]`.
 */
export function intraBacheWindowsByMemberDate(
  intraBaches: ReadonlyMap<string, ReadonlyMap<string, readonly TaskGapDetail[]>>,
): Map<string, CoverageWindowSec[]> {
  const out = new Map<string, CoverageWindowSec[]>()
  for (const [memberId, byDate] of intraBaches) {
    for (const [date, gaps] of byDate) {
      const windows: CoverageWindowSec[] = []
      for (const gap of gaps) {
        const fromSec = secondsOfDay(gap.from)
        const toSec = secondsOfDay(gap.to)
        if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) continue
        windows.push({ startSec: fromSec, endSec: toSec })
      }
      if (windows.length > 0) out.set(`${memberId}|${date}`, windows)
    }
  }
  return out
}

/**
 * Piezas INTRA (modelo baches-overtime-in-tarea 2026-09-30) de UN (miembro,
 * fecha) como entradas de `countCountedPauses`: los cortitos
 * (`buildIntraExcessRanges`) y los baches intra (`buildIntraBacheDetails`).
 *
 * `alreadyNetted: true` — el remanente ya trae M restado, así que la pieza NO
 * puede volver a pasar por el piso de tolerancia (un remanente de 420 s con
 * M=180 es cortito, no un micro). Misma unidad/cobertura/período que los
 * buckets y que la timeline unificada:
 * - período por el INICIO de la ventana (la asignación del audit);
 * - un tramo que pisa cobertura externa (otra iniciativa/tarea) es un switch y
 *   no cuenta (`isCoveredExternal`); el cortito además respeta el gate R4 del
 *   acumulador (`isCoveredRange` = cobertura externa o ventana de un
 *   intra-bache padre). El bache intra NO se auto-bloquea con la ventana R4
 *   (su propia ventana siempre se solapa): solo mira la cobertura externa.
 *
 * Reutiliza las MISMAS ventanas y los MISMOS predicados que el fold de exceso
 * (cero extracción nueva) para que el header cierre con los buckets.
 */
type IntraCountedPauseInput = {
  seconds: number
  covered: boolean
  period: ReturnType<typeof excessPeriodOfSecondsOfDay>
  alreadyNetted: true
}

function intraCountedPauseInputs(
  memberId: string,
  date: string,
  intraRanges: ReadonlyMap<string, ReadonlyMap<string, readonly ExcessGapRange[]>> | undefined,
  intraBaches: ReadonlyMap<string, ReadonlyMap<string, readonly TaskGapDetail[]>> | undefined,
  isCoveredExternal: (memberId: string, date: string, fromSec: number, toSec: number) => boolean,
  isCoveredRange: (memberId: string, date: string, fromSec: number, toSec: number) => boolean,
): IntraCountedPauseInput[] {
  const out: IntraCountedPauseInput[] = []
  for (const range of intraRanges?.get(memberId)?.get(date) ?? []) {
    out.push({
      seconds: range.netSeconds,
      covered: isCoveredRange(memberId, date, range.fromSec, range.toSec),
      period: excessPeriodOfSecondsOfDay(range.fromSec),
      alreadyNetted: true,
    })
  }
  for (const gap of intraBaches?.get(memberId)?.get(date) ?? []) {
    const fromSec = parseBacheDaySeconds(gap.from)
    const toSec = parseBacheDaySeconds(gap.to)
    if (fromSec === null || toSec === null) continue
    out.push({
      seconds: gap.seconds,
      covered: isCoveredExternal(memberId, date, fromSec, toSec),
      period: excessPeriodOfSecondsOfDay(fromSec),
      alreadyNetted: true,
    })
  }
  return out
}

/**
 * Predicados de cobertura del modelo intra (compartidos por el fold de exceso
 * y el header, así el conteo no puede divergir):
 * - `isCoveredExternal`: la ventana [fromScan, toSec] pisa trabajo de OTRA
 *   iniciativa/tarea (`coverageSec`) — un switch, no una pausa;
 * - `isCoveredRange`: lo anterior O la ventana de un intra-bache padre (gate
 *   R4: el inter que pisa un bache intra ya se contó como bache).
 */
function intraCoveragePredicates(
  coverageSec: ReadonlyMap<string, readonly CoverageWindowSec[]>,
  intraWindows: ReadonlyMap<string, readonly CoverageWindowSec[]>,
): {
  isCoveredExternal: (memberId: string, date: string, fromSec: number, toSec: number) => boolean
  isCoveredRange: (memberId: string, date: string, fromSec: number, toSec: number) => boolean
} {
  const isCoveredExternal = (memberId: string, date: string, fromSec: number, toSec: number): boolean => {
    const windows = coverageSec.get(`${memberId}|${date}`)
    return !!windows && windows.length > 0 && isCoveredByWindows(fromSec, toSec, windows)
  }
  const isCoveredRange = (memberId: string, date: string, fromSec: number, toSec: number): boolean => {
    const intra = intraWindows.get(`${memberId}|${date}`) ?? []
    if (intra.length > 0 && isCoveredByWindows(fromSec, toSec, intra)) return true
    return isCoveredExternal(memberId, date, fromSec, toSec)
  }
  return { isCoveredExternal, isCoveredRange }
}

/**
 * Ventanas INTRA de bache por (miembro, fecha) para el DESCUENTO del header de
 * planilla (auditoría 2026-09-30).
 *
 * Por qué: el header calcula su término "justificado" con
 * `justifiedBacheSecondsOf` sobre `gapDetails`, que es la extracción INTER. Las
 * ventanas intra viven aparte (`buildIntraBacheDetails`) y sí entran en
 * `pauseTotals.bacheSeconds`, así que sin esta lista la justificación de un
 * intra —que el modal acepta y el `BachePersonDialog` muestra como 100 %— NUNCA
 * se descontaba del chip "libres" ni del cierre del diálogo de la hoja.
 *
 * `coveredBy` viaja con el MISMO veredicto que usa `countCountedPauses`
 * (`isCoveredExternal`): un intra cubierto por otra iniciativa no está en
 * `bacheSeconds`, así que su justificación tampoco puede entrar al descuento (si
 * entrara, el cap de `pendingTaskDayLibres` lo descontaría de OTRO bache).
 */
function intraBacheWindowsForJustification(
  intraBaches: ReadonlyMap<string, ReadonlyMap<string, readonly TaskGapDetail[]>>,
  isCoveredExternal: (memberId: string, date: string, fromSec: number, toSec: number) => boolean,
): Map<string, Map<string, TaskGapDetail[]>> {
  const out = new Map<string, Map<string, TaskGapDetail[]>>()
  for (const [memberId, byDate] of intraBaches) {
    for (const [date, gaps] of byDate) {
      if (gaps.length === 0) continue
      const list = gaps.map((gap) => {
        const fromSec = parseBacheDaySeconds(gap.from)
        const toSec = parseBacheDaySeconds(gap.to)
        if (fromSec === null || toSec === null) return gap
        return isCoveredExternal(memberId, date, fromSec, toSec)
          ? { ...gap, coveredBy: [EXTERNAL_WORK_FALLBACK_LABEL] }
          : gap
      })
      let byDateOut = out.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        out.set(memberId, byDateOut)
      }
      byDateOut.set(date, list)
    }
  }
  return out
}

/** Claves `memberId|date` presentes en un map anidado (una pasada, sin queries). */
function memberDateKeys(map: ReadonlyMap<string, ReadonlyMap<string, unknown>>): string[] {
  const keys: string[] = []
  for (const [memberId, byDate] of map) {
    for (const date of byDate.keys()) keys.push(`${memberId}|${date}`)
  }
  return keys
}

/**
 * Mismo algoritmo de gaps que el sync: filas con timestamp_start && timestamp_end,
 * ordenadas por timestamp_start, gap = curr.start − prev.end (ms > 0). Cada gap
 * queda como ventana [fin de la anterior, inicio de la siguiente]. Se recorta a 5
 * por (miembro, día): la UI decide cuántos mostrar y el payload se mantiene liviano.
 */
export function buildGapDetails(
  /**
   * Acepta la proyección angosta `TaskSheetRowSpan` (o una fila completa): solo
   * lee `memberId`, `date`, `timestampStart` y `timestampEnd`.
   */
  rows: readonly TaskSheetRowSpan[],
  thresholdSeconds: number,
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]> = new Map(),
  /**
   * Tope de ventanas SERVIDAS por (miembro, día) (payload liviano). La
   * agregación (overview) y los diálogos usan `Infinity` (sin capar): todas
   * las ventanas cuentan y consumen el flex en orden cronológico, igual que
   * el writer de stats.
   */
  maxPerDay = 5,
  /**
   * Piso de segundos servidos (default `BACHE_MIN_SECONDS`, el piso canónico).
   * El modelo de exceso (rework-baches T4.2) pasa 0 para recibir TAMBIÉN los
   * huecos sub-10-min y clasificarlos por pieza; el resto de los callers
   * conserva el piso canónico sin cambios.
   */
  minSecondsFloor = BACHE_MIN_SECONDS,
): Map<string, Map<string, TaskGapDetail[]>> {
  const byMemberDate = new Map<string, TaskSheetRowSpan[]>()
  for (const row of rows) {
    if (!row.timestampStart || !row.timestampEnd) continue
    const key = `${row.memberId}|${row.date}`
    let group = byMemberDate.get(key)
    if (!group) {
      group = []
      byMemberDate.set(key, group)
    }
    group.push(row)
  }

  const details = new Map<string, Map<string, TaskGapDetail[]>>()
  for (const [key, group] of byMemberDate) {
    // D2 (2026-09-25): colapsar spans idénticos ANTES de los gaps inter-lote
    // (afecta huecos y, por lo tanto, el bache/exceso).
    const uniqueRows = dedupeIdenticalRowSpans(group)
    if (uniqueRows.length < 2) continue
    uniqueRows.sort((a, b) => (a.timestampStart! < b.timestampStart! ? -1 : a.timestampStart! > b.timestampStart! ? 1 : 0))
    const gaps: TaskGapDetail[] = []
    const busy = busyByMemberDate.get(key)
    for (let i = 1; i < uniqueRows.length; i++) {
      const prev = uniqueRows[i - 1]
      const curr = uniqueRows[i]
      // Same lunch-aware + task-threshold gap as the sync: lunch
      // (13:00–14:00 + 5min grace) y gaps bajo el piso GLOBAL de 10 min
      // (o el umbral de la tarea, si es mayor) nunca llegan a la UI. El piso
      // es configurable (`minSecondsFloor`) para el modelo de exceso.
      const seconds = gapBetweenRows(prev.timestampEnd!, curr.timestampStart!, curr.timestampEnd!, busy)
      if (Number.isNaN(seconds) || seconds < Math.max(thresholdSeconds, minSecondsFloor)) continue
      // La ventana visible respeta el corte de jornada (17:30 ART): un hueco
      // 17:00→21:00 se lee 17:00→17:30.
      const fromStamp = clipSheetStampToEngineDay(prev.timestampEnd!)
      const toStamp = capSheetStampToEngineDay(
        secondsOfDay(curr.timestampStart!) >= secondsOfDay(prev.timestampEnd!)
          ? curr.timestampStart!
          : curr.timestampEnd!,
      )
      if (!fromStamp || !toStamp) continue
      gaps.push({
        from: fromStamp,
        to: toStamp,
        seconds,
      })
    }
    // Decisión de producto (2026-09-25, ratificada por el modelo
    // baches-overtime-in-tarea 2026-09-30): el span de UNA fila de planilla no
    // es un bache POR SÍ MISMO; su bache es el REMANENTE `net − M` y lo emiten
    // `buildIntraBacheDetails` (modelo) / `computeIntraTaskGaps` (alerta), no
    // este extractor inter. Esta rama creaba una ventana "intra-tarea" igual al
    // span de toda fila ≥15 min y duplicaba el mismo minuto: el modal mostraba
    // "justificados 31'" mientras el header contaba 0'. Se elimina la rama y el
    // bache queda SOLO entre tareas (abajo).
    // Dedupe por ventana: una copia duplicada del origen con la MISMA
    // (from, to) jamás pinta dos cards/timelines iguales.
    const uniqueGaps = new Map<string, { from: string; to: string; seconds: number }>()
    for (const gap of gaps) uniqueGaps.set(`${gap.from}|${gap.to}`, gap)
    gaps.length = 0
    gaps.push(...uniqueGaps.values())
    if (gaps.length === 0) continue
    gaps.sort((a, b) => b.seconds - a.seconds)
    const [memberId, date] = key.split("|")
    let byDate = details.get(memberId)
    if (!byDate) {
      byDate = new Map()
      details.set(memberId, byDate)
    }
    byDate.set(date, gaps.slice(0, maxPerDay))
  }
  return details
}

/**
 * Marca la cobertura externa sobre detalles ya construidos (misma regla del
 * writer: overlap estricto, sin prorrateo, nombres deduplicados). Mutación
 * in-place: cada hueco cubierto gana `coveredBy` y queda excluido de los
 * netos que consumen las superficies.
 */
export function markGapDetailsCoverage(
  details: Map<string, Map<string, TaskGapDetail[]>>,
  coverageByMemberDate: ReadonlyMap<string, ReadonlyArray<ExternalWorkInterval>>,
): void {
  for (const [memberId, byDate] of details) {
    for (const [date, gaps] of byDate) {
      const marked = markCoveredGaps(gaps, coverageByMemberDate.get(`${memberId}|${date}`))
      byDate.set(date, marked.gaps)
    }
  }
}

/** Capa el servido a N ventanas por (miembro, día) (las más largas primero). */
export function capGapDetails(
  details: Map<string, Map<string, TaskGapDetail[]>>,
  maxPerDay = 5,
): Map<string, Map<string, TaskGapDetail[]>> {
  for (const [, byDate] of details) {
    for (const [date, gaps] of byDate) {
      if (gaps.length > maxPerDay) {
        byDate.set(
          date,
          [...gaps].sort((a, b) => b.seconds - a.seconds).slice(0, maxPerDay),
        )
      }
    }
  }
  return details
}

/**
 * Totales frescos de UN grupo (miembro, fecha) con la MISMA matemática del
 * writer (sobrevivientes): sirve para detectar stats
 * viejos sin releer ventanas persistidas.
 */
function freshGapTotals(gaps: ReadonlyArray<TaskGapDetail>): {
  totalGapSeconds: number
  maxGapSeconds: number
  gapCount: number
} {
  let totalGapSeconds = 0
  let maxGapSeconds = 0
  let gapCount = 0
  for (const gap of gaps) {
    if (gap.coveredBy && gap.coveredBy.length > 0) continue
    totalGapSeconds += gap.seconds
    if (gap.seconds > maxGapSeconds) maxGapSeconds = gap.seconds
    gapCount += 1
  }
  return { totalGapSeconds, maxGapSeconds, gapCount }
}

/**
 * Fechas con stats viejos: los huecos frescos (ya marcados con cobertura y
 * flex) no coinciden con el stat persistido `done` en total/máximo/conteo.
 * Solo miembros linkeados (los stats leídos están scoped a ellos; el resto
 * conserva el comportamiento de siempre). Sin ventanas persistidas que
 * comparar: la comparación es numérica contra la misma matemática del writer.
 */
export function findStaleGapDetailDates(
  details: Map<string, Map<string, TaskGapDetail[]>>,
  stats: TaskDayStat[],
  linkedMemberIds: ReadonlySet<string>,
  /**
   * Tope de servido aplicado a `details` (el payload capa en 5 por día): los
   * grupos que lo alcanzan no son comparables (podrían estar recortados) y se
   * saltean — el sello de frescura sigue mandando para ellos. El fallback y la
   * rama scoped comparan sin capar (`Infinity`, ven el set completo).
   */
  servedCap = Infinity,
): string[] {
  const statByKey = new Map<string, TaskDayStat>()
  for (const stat of stats) {
    if (stat.result !== "done") continue
    if (!linkedMemberIds.has(stat.memberId)) continue
    statByKey.set(`${stat.memberId}|${stat.date}`, stat)
  }
  const stale = new Set<string>()
  for (const [memberId, byDate] of details) {
    if (!linkedMemberIds.has(memberId)) continue
    for (const [date, gaps] of byDate) {
      if (gaps.length >= servedCap) continue
      const fresh = freshGapTotals(gaps)
      const stored = statByKey.get(`${memberId}|${date}`)
      // Sin stat pero con huecos frescos: fecha nunca recomputada.
      if (!stored) {
        if (fresh.gapCount > 0) stale.add(date)
        continue
      }
      if (
        (stored.totalGapSeconds ?? 0) !== fresh.totalGapSeconds ||
        (stored.maxGapSeconds ?? 0) !== fresh.maxGapSeconds ||
        (stored.gapCount ?? 0) !== fresh.gapCount
      ) {
        stale.add(date)
      }
    }
  }
  // Simétrico: stat con huecos pero sin detalle fresco (umbral o reuniones
  // cambiaron, o filas que ya no generan hueco) también es una fecha vieja.
  for (const [key, stored] of statByKey) {
    if ((stored.gapCount ?? 0) <= 0) continue
    const separator = key.lastIndexOf("|")
    const memberId = key.slice(0, separator)
    const date = key.slice(separator + 1)
    if ((details.get(memberId)?.get(date) ?? []).length === 0) stale.add(date)
  }
  return [...stale].sort()
}

/**
 * Sanea stats viejos re-sincronizando las fechas afectadas (el mismo writer
 * que usan el sync CSV y el push: idempotente, mismos números). Best-effort:
 * un fallo jamás rompe el render (se sirve lo recalculado igual).
 */
// Pending maintenance only; never cache a completed repair or viewer output.
const sheetStatRepairsInFlight = new Map<string, Promise<boolean>>()
async function healStaleGapDetailDates(
  taskId: string,
  staleDates: string[],
  inputFingerprint?: string,
): Promise<boolean> {
  if (staleDates.length === 0) return false
  try {
    const task = await getTaskById(taskId)
    if (!task) return false
    const repair = async (): Promise<boolean> => {
      try {
        await recomputeTaskSheetDates(task, staleDates, {
          syncStamp: task.lastSyncedAt ?? new Date().toISOString(),
          // Maintenance is not a sync event. Canonical stats still use the
          // writer, but aggregates and notification emission remain sync-only.
          skipAggregates: true,
          skipNotifications: true,
        })
        return true
      } catch {
        return false
      }
    }
    // Only scoped callers provide all source inputs (including meetings and
    // external coverage). Do not coalesce older callers with unknown inputs.
    if (!inputFingerprint) return repair()
    const key = JSON.stringify([process.env.TURSO_DATABASE_URL ?? "file", taskId,
      task.gapThresholdSeconds, task.maxGapToleranceSeconds, task.sheetContentVersion,
      task.lastSyncedAt, [...staleDates].sort(), inputFingerprint])
    const existing = sheetStatRepairsInFlight.get(key)
    if (existing) return existing
    const pending = repair()
    sheetStatRepairsInFlight.set(key, pending)
    try {
      return await pending
    } finally {
      if (sheetStatRepairsInFlight.get(key) === pending) sheetStatRepairsInFlight.delete(key)
    }
  } catch {
    return false
  }
}

/**
 * Ventanas de trabajo por (miembro, fecha) desde filas con timestamps, ordenadas
 * por `timestampStart` (span CRUDO de cada fila dedupeda product-aware).
 *
 * Devuelve el SPAN, no el trabajo efectivo: el modelo
 * baches-overtime-in-tarea (2026-09-30) resuelve `work = min(net, M)` y el
 * intra `net − M` en CADA consumidor con la tolerancia de la tarea
 * (`calcIntensity`/`buildIntensityFromWindows`, `sheetWindowsToUnified` +
 * `buildUnifiedDayTimeline`, `buildTimeline` del detalle) — truncar acá
 * rompería el cálculo del net de los que necesitan el span completo.
 * Exported for the sheet aggregated report (same grouping, no second math).
 */
export function buildTaskWindows(rows: TaskSheetRow[]): Map<string, Map<string, TaskWindow[]>> {
  const byMemberDate = new Map<string, TaskSheetRow[]>()
  for (const row of rows) {
    if (!row.timestampStart || !row.timestampEnd) continue
    const key = `${row.memberId}|${row.date}`
    let group = byMemberDate.get(key)
    if (!group) {
      group = []
      byMemberDate.set(key, group)
    }
    group.push(row)
  }
  const result = new Map<string, Map<string, TaskWindow[]>>()
  for (const [key, group] of byMemberDate) {
    // D2 (2026-09-25): un span idéntico cuenta UNA vez — el trabajo no se
    // duplica cuando el insumo repite la fila (mismo start/fin).
    const uniqueRows = dedupeIdenticalRowSpans(group)
    uniqueRows.sort((a, b) => (a.timestampStart! < b.timestampStart! ? -1 : a.timestampStart! > b.timestampStart! ? 1 : 0))
    const windows: TaskWindow[] = uniqueRows.map((r) => ({ start: r.timestampStart!, end: r.timestampEnd! }))
    const [memberId, date] = key.split("|")
    let byDate = result.get(memberId)
    if (!byDate) {
      byDate = new Map()
      result.set(memberId, byDate)
    }
    byDate.set(date, windows)
  }
  return result
}

/**
 * Intensidad por (memberId, date) SOLO para las claves que el cliente
 * consulta: los días "done" con cobertura o gaps (las mismas claves del mapa
 * de gaps). Sin claves extra, el payload no crece.
 */
function buildIntensityFromWindows(
  windowsByMemberDate: Map<string, Map<string, TaskWindow[]>>,
  stats: TaskDayStat[],
  maxToleranceSeconds?: number | null,
): Map<string, Map<string, number>> {
  const intensity = new Map<string, Map<string, number>>()
  for (const stat of stats) {
    if (stat.result !== "done") continue
    if (!((stat.gapCount ?? 0) > 0 || (stat.coverageStart && stat.coverageEnd))) continue
    const windows = windowsByMemberDate.get(stat.memberId)?.get(stat.date) ?? []
    let byDate = intensity.get(stat.memberId)
    if (!byDate) {
      byDate = new Map()
      intensity.set(stat.memberId, byDate)
    }
    // Baches-overtime-in-tarea 2026-09-30: con M cada fila aporta min(D, M) al
    // trabajo — el intra exceso/bache no cuenta como trabajo.
    byDate.set(stat.date, calcIntensity(windows, stat.totalGapSeconds ?? 0, maxToleranceSeconds))
  }
  return intensity
}

// ---------------------------------------------------------------------------
// Payload derivado persistido por tarea (Etapa 2: la vista no escanea filas)
//
// La vista de planilla necesita stats + gaps + intensidad de TODO el histórico
// de la tarea; reconstruirlos en cada render cuesta `SELECT * FROM
// task_sheet_rows WHERE task_id = ?` (106k filas en M6 → 55,65M Rows Read/día).
// El derivado se persiste por tarea (`task_sheet_derived`) y lo escribe el
// WRITER (`recomputeTaskSheetDates`), que ya lee solo las fechas afectadas:
// mergea esas fechas en el payload existente. El render lo lee con 1 fila.
//
// PARIDAD: el payload es el MISMO derivado que el cache in-process de 30s
// (`SheetDerivedCacheEntry`); todas las piezas son por (miembro, fecha), así
// que reemplazar las fechas afectadas y conservar el resto da exactamente lo
// mismo que recalcular todo (tests de paridad + verificación sobre copia de
// prod).
// ---------------------------------------------------------------------------

/** Fragmentos por (miembro, fecha) del derivado. */
export type SheetDerivedFragments = {
  /** Stats de las fechas involucradas (todas las columnas, todos los miembros). */
  stats: TaskDayStat[]
  gapDetails: Array<{ memberId: string; date: string; gaps: TaskGapDetail[] }>
  intensity: Array<{ memberId: string; date: string; value: number }>
}

/**
 * Payload persistido: el derivado en JSON plano (mismo contenido que
 * `SheetDerivedCacheEntry`, serializable). `gapThresholdSeconds` viaja porque
 * `gapDetails` depende del umbral de la tarea: si cambió, el payload no sirve.
 * `maxGapToleranceSeconds` viaja como sello del modelo de exceso (R1.4): si la
 * tolerancia de la tarea cambió, el derivado se invalida y se recalcula. Es
 * opcional para no romper payloads previos: ausente ⇒ se asume igual a
 * `gapThresholdSeconds` (las tareas existentes conservaron ese valor en el
 * backfill de la migración 081).
 */
export type SheetDerivedPayload = {
  version: 1
  gapThresholdSeconds: number
  maxGapToleranceSeconds?: number
  /**
   * Miembros linkeados a la planilla cuando se calculó: `stats` viene de
   * `listStatsAllTime(taskId, links)`, así que si el roster de la tarea cambió
   * el payload ya no representa lo mismo (un member deslinkeado desaparece del
   * view). El render compara este set con los links actuales.
   */
  memberIds: string[]
  stats: TaskDayStat[]
  gapDetails: Array<{ memberId: string; date: string; gaps: TaskGapDetail[] }>
  intensity: Array<{ memberId: string; date: string; value: number }>
}

/**
 * Comparador de stats con el MISMO orden que `listStatsAllTime`
 * (`ORDER BY date, member_id, result` sobre TEXT = collation BINARY = orden de
 * code units, igual que `<`/`>` en JS para estos valores ASCII).
 */
function compareStats(a: TaskDayStat, b: TaskDayStat): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1
  if (a.memberId !== b.memberId) return a.memberId < b.memberId ? -1 : 1
  if (a.result !== b.result) return a.result < b.result ? -1 : 1
  return 0
}

/**
 * Calcula los fragmentos derivados a partir de filas + stats YA cargados (los
 * que el caller tenga en la mano: todas las filas en el render, solo las
 * fechas afectadas en el writer). `gapDetails` se capa a 5 por (miembro,
 * fecha) igual que `buildGapDetails`; `intensity` solo para días done con
 * gaps/cobertura, igual que `buildIntensityFromWindows`.
 *
 * `coverageByMemberDate` (opcional, solo el writer lo pasa): los tramos que
 * pisan trabajo en otra tarea/iniciativa quedan LISTADOS con `coveredBy` (la UI
 * los rotula "Cambio de iniciativa") — los números ya los excluye el persistido
 * (`totalGapSeconds`/`gapCount`), que es lo que consumen las superficies.
 */
export function buildSheetDerivedFragments(
  rows: TaskSheetRow[],
  stats: TaskDayStat[],
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]> = new Map(),
  coverageByMemberDate?: ReadonlyMap<string, ReadonlyArray<ExternalWorkInterval>>,
  maxToleranceSeconds?: number | null,
): SheetDerivedFragments {
  // Mismo pipeline que el render (cobertura → flex sobre el set completo →
  // capa de servido): las marcas viajan en el payload para que las cards
  // lean los mismos huecos que los stats netos del writer. Piso ÚNICO de
  // 10 min (R1.3, T6.4): el umbral legacy por tarea ya no eleva el piso.
  const details = buildGapDetails(rows, BACHE_MIN_SECONDS, busyByMemberDate, Infinity)
  if (coverageByMemberDate) markGapDetailsCoverage(details, coverageByMemberDate)
  capGapDetails(details, 5)
  const gapDetailsFlat: SheetDerivedFragments["gapDetails"] = []
  for (const [memberId, byDate] of details) {
    for (const [date, gaps] of byDate) gapDetailsFlat.push({ memberId, date, gaps })
  }
  const intensityFlat: SheetDerivedFragments["intensity"] = []
  for (const [memberId, byDate] of buildIntensityFromWindows(buildTaskWindows(rows), stats, maxToleranceSeconds)) {
    for (const [date, value] of byDate) intensityFlat.push({ memberId, date, value })
  }
  return { stats: [...stats], gapDetails: gapDetailsFlat, intensity: intensityFlat }
}

/**
 * Mergea fragmentos (fechas afectadas) en un payload existente: reemplaza las
 * entradas de esas fechas y conserva el resto. Mismos números que recalcular
 * todo porque todas las piezas son por (miembro, fecha).
 */
export function mergeSheetDerivedPayload(
  payload: SheetDerivedPayload,
  fragments: SheetDerivedFragments,
  affectedDates: ReadonlySet<string>,
  gapThresholdSeconds: number,
  memberIds: string[],
  maxGapToleranceSeconds?: number,
): SheetDerivedPayload {
  const keepDate = (date: string): boolean => !affectedDates.has(date)
  const stats = [...payload.stats.filter((stat) => keepDate(stat.date)), ...fragments.stats].sort(compareStats)
  const gapDetails = [
    ...payload.gapDetails.filter((entry) => keepDate(entry.date)),
    ...fragments.gapDetails,
  ]
  const intensity = [
    ...payload.intensity.filter((entry) => keepDate(entry.date)),
    ...fragments.intensity,
  ]
  // El sello de tolerancia se preserva/actualiza explícitamente: si el writer
  // no lo pasa, se conserva el del payload base (nunca se inventa uno nuevo).
  const tolerance = maxGapToleranceSeconds ?? payload.maxGapToleranceSeconds
  return {
    version: 1,
    gapThresholdSeconds,
    ...(tolerance !== undefined ? { maxGapToleranceSeconds: tolerance } : {}),
    memberIds,
    stats,
    gapDetails,
    intensity,
  }
}

/** Payload → entry de cache (mismo shape que el camino viejo). */
function derivedEntryFromPayload(payload: SheetDerivedPayload): SheetDerivedCacheEntry {
  const gapDetails = new Map<string, Map<string, TaskGapDetail[]>>()
  for (const entry of payload.gapDetails) {
    let byDate = gapDetails.get(entry.memberId)
    if (!byDate) {
      byDate = new Map()
      gapDetails.set(entry.memberId, byDate)
    }
    byDate.set(entry.date, entry.gaps)
  }
  const intensity = new Map<string, Map<string, number>>()
  for (const entry of payload.intensity) {
    let byDate = intensity.get(entry.memberId)
    if (!byDate) {
      byDate = new Map()
      intensity.set(entry.memberId, byDate)
    }
    byDate.set(entry.date, entry.value)
  }
  return { at: Date.now(), stats: payload.stats, gapDetails, intensity }
}

/** Entry de cache → payload persistible (para la vía de fallback/poblado). */
function payloadFromEntry(
  entry: SheetDerivedCacheEntry,
  gapThresholdSeconds: number,
  memberIds: string[],
  maxGapToleranceSeconds: number,
): SheetDerivedPayload {
  const gapDetails: SheetDerivedPayload["gapDetails"] = []
  for (const [memberId, byDate] of entry.gapDetails) {
    for (const [date, gaps] of byDate) gapDetails.push({ memberId, date, gaps })
  }
  const intensity: SheetDerivedPayload["intensity"] = []
  for (const [memberId, byDate] of entry.intensity) {
    for (const [date, value] of byDate) intensity.push({ memberId, date, value })
  }
  return { version: 1, gapThresholdSeconds, maxGapToleranceSeconds, memberIds, stats: entry.stats, gapDetails, intensity }
}

/**
 * Persiste el payload derivado de una tarea (best-effort: un fallo de escritura
 * no debe romper el render ni el sync — se reintenta en la próxima pasada).
 */
async function persistTaskSheetDerived(
  taskId: string,
  payload: SheetDerivedPayload,
  computedAt: string,
): Promise<void> {
  try {
    await upsertTaskSheetDerived(taskId, JSON.stringify(payload), payload.gapThresholdSeconds, computedAt)
  } catch {
    // Derivado: nunca bloquea (peor caso se vuelve a calcular).
  }
}

/**
 * Escribe el payload derivado tras un recompute, mergeando SOLO las fechas
 * afectadas. Si la tarea todavía no tiene payload, NO se crea uno parcial (el
 * render lo puebla completo la primera vez): un payload incompleto daría
 * números falsos y el render lo creería fresco.
 *
 * `syncStamp` es el sello ISO que el caller estampa en `tasks.last_synced_at`:
 * el payload queda con el MISMO sello, así el render no lo ve viejo por
 * segundos de diferencia entre el recompute y el sellado del sync.
 */
export async function refreshTaskSheetDerivedPayload(
  task: Task,
  affectedDates: string[],
  rows: TaskSheetRow[],
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]>,
  syncStamp: string,
  coverageByMemberDate?: ReadonlyMap<string, ReadonlyArray<ExternalWorkInterval>>,
): Promise<void> {
  if (affectedDates.length === 0) return
  try {
    const stored = await getTaskSheetDerived(task.id)
    if (!stored) return
    const current = parseSheetDerivedPayload(stored.payload)
    // Payload de otra versión/umbral/tolerancia: el render lo va a recalcular
    // completo (R1.4: cambiar la tolerancia invalida el derivado).
    if (!current || current.gapThresholdSeconds !== task.gapThresholdSeconds) return
    if (payloadToleranceSeconds(current) !== task.maxGapToleranceSeconds) return
    // Roster de la planilla: los stats del payload están scoped a los miembros
    // linkeados (`listStatsAllTime`). Si el set cambió, mergear dejaría un
    // payload inconsistente (miembros viejos/nuevos) → que el render lo
    // reconstruya completo.
    const links = await listTaskSheetMembers(task.id)
    const memberIds = [...new Set(links.map((link) => link.memberId))].sort()
    if (!sameStringSet(memberIds, current.memberIds)) return
    const linkIds = new Set(memberIds)
    const stats = (await listStatsByDates(task.id, affectedDates)).filter((stat) => linkIds.has(stat.memberId))
    const fragments = buildSheetDerivedFragments(
      rows,
      stats,
      busyByMemberDate,
      coverageByMemberDate,
      task.maxGapToleranceSeconds,
    )
    const merged = mergeSheetDerivedPayload(
      current,
      fragments,
      new Set(affectedDates),
      task.gapThresholdSeconds,
      memberIds,
      task.maxGapToleranceSeconds,
    )
    await persistTaskSheetDerived(task.id, merged, syncStamp)
  } catch {
    // Best-effort: el render recalcula si el payload quedó viejo.
  }
}

/** Compara dos listas de ids como sets (el payload las guarda ordenadas). */
function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const setB = new Set(b)
  return a.every((value) => setB.has(value))
}

/**
 * Tolerancia sellada en el payload (R1.4). Payloads previos a la migración 081
 * no traen el campo: se asume igual al umbral de bache, que es el valor que la
 * migración backfilleó en `tasks.max_gap_tolerance_seconds` para las tareas
 * existentes (evita invalidar todo el histórico en el deploy).
 */
function payloadToleranceSeconds(payload: SheetDerivedPayload): number {
  return payload.maxGapToleranceSeconds ?? payload.gapThresholdSeconds
}

/** Parseo defensivo del payload (versión desconocida o JSON roto → null). */
export function parseSheetDerivedPayload(raw: string): SheetDerivedPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SheetDerivedPayload> | null
    if (!parsed || parsed.version !== 1) return null
    if (typeof parsed.gapThresholdSeconds !== "number") return null
    if (!Array.isArray(parsed.memberIds)) return null
    if (!Array.isArray(parsed.stats) || !Array.isArray(parsed.gapDetails) || !Array.isArray(parsed.intensity)) return null
    return {
      version: 1,
      gapThresholdSeconds: parsed.gapThresholdSeconds,
      ...(typeof parsed.maxGapToleranceSeconds === "number"
        ? { maxGapToleranceSeconds: parsed.maxGapToleranceSeconds }
        : {}),
      memberIds: parsed.memberIds as string[],
      stats: parsed.stats as TaskDayStat[],
      gapDetails: parsed.gapDetails as SheetDerivedPayload["gapDetails"],
      intensity: parsed.intensity as SheetDerivedPayload["intensity"],
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Cache TTL de insumos pesados por tarea (solo proceso del server web)
// ---------------------------------------------------------------------------

/**
 * La vista de planilla escanea TODAS las filas de la tarea (histórico) y
 * recalcula gaps + busy index + ventanas. Dos capas lo evitan:
 * 1. PAYLOAD PERSISTIDO por tarea (`task_sheet_derived`): lo escribe el writer
 *    con las fechas que cambiaron; el render lo lee con 1 fila. Si falta, está
 *    viejo (sello del sync posterior), cambió el umbral, o el JSON no parsea →
 *    se recalcula como siempre y se persiste (peor caso = comportamiento
 *    previo, nunca peor).
 * 2. Cache in-process de 5min (`sheetDerivedCache`): evita repetir incluso esa
 *    lectura dentro del mismo proceso. La invalidación explícita
 *    (`invalidateTaskSheetDerivedCache`) sigue igual tras mutaciones.
 */
const SHEET_DERIVED_CACHE_TTL_MS = 300_000

/**
 * Ventana de frescura del derivado persistido (60s): durante una tormenta de
 * pushes (M6/1688/Shipping, varios por tick de 5 min) cada push — incluso los
 * no-op sin filas nuevas — estampa `tasks.last_synced_at` y invalida el cache
 * in-process, así que el chequeo `computed_at >= lastSyncedAt` falla en CADA
 * page load y el render cae al recálculo completo (scan de filas + busy index
 * + cobertura + heal + upserts), que a su vez escribe. El gate de abajo
 * cortocircuita ese ciclo: si el payload se computó hace menos de 60s se sirve
 * directo, sin S1 ni heal ni fallback.
 *
 * INVARIANTE que lo hace seguro: los writers (`recomputeTaskSheetDates`, vía
 * push o sync) recalculan las fechas afectadas ANTES de persistir el payload,
 * así que un payload reciente ya contiene los últimos writes — el gate solo
 * saltea la verificación/saneado EXTRA, nunca los datos. Umbral y roster se
 * siguen validando; cualquier duda ⇒ camino exacto de siempre.
 */
const SHEET_DERIVED_FRESH_WINDOW_SECONDS = 60

/**
 * `true` si el sello `computed_at` del derivado es de hace menos de
 * `SHEET_DERIVED_FRESH_WINDOW_SECONDS` (reloj de pared). Sellos inválidos o
 * futuros ⇒ `false` (camino exacto de siempre).
 */
function isSheetDerivedFreshByWallClock(computedAt: string): boolean {
  const computedMs = Date.parse(computedAt)
  if (!Number.isFinite(computedMs)) return false
  const ageMs = Date.now() - computedMs
  return ageMs >= 0 && ageMs <= SHEET_DERIVED_FRESH_WINDOW_SECONDS * 1000
}

type SheetDerivedCacheEntry = {
  at: number
  stats: TaskDayStat[]
  gapDetails: Map<string, Map<string, TaskGapDetail[]>>
  intensity: Map<string, Map<string, number>>
}

const sheetDerivedCache = new Map<string, SheetDerivedCacheEntry>()

/** Invalida el cache de insumos de una tarea (llamar tras mutar filas/stats). */
export function invalidateTaskSheetDerivedCache(taskId: string): void {
  sheetDerivedCache.delete(taskId)
}

/**
 * Derivado de una tarea: primero el cache in-process, después el payload
 * persistido (si es fresco) y, si no, el cálculo completo desde las filas
 * (que además puebla el payload para los próximos renders).
 *
 * Frescura: `computed_at` (sello del sync que escribió el payload) debe ser
 * >= `task.lastSyncedAt`, ni el umbral ni la tolerancia pudieron cambiar y el
 * roster linkeado debe ser el mismo set (los stats del payload están scoped a
 * los links). Cualquier duda ⇒ recálculo completo (peor caso = comportamiento
 * previo).
 *
 * `linkedMemberIds` viene del caller (ya leyó los links de la tarea): evita una
 * query extra para validar el set.
 */
async function getSheetDerivedCached(
  taskId: string,
  gapThresholdSeconds: number,
  maxGapToleranceSeconds: number,
  lastSyncedAt: string | null | undefined,
  linkedMemberIds: readonly string[],
): Promise<SheetDerivedCacheEntry> {
  const cached = sheetDerivedCache.get(taskId)
  if (cached && Date.now() - cached.at < SHEET_DERIVED_CACHE_TTL_MS) return cached

  const memberIds = [...new Set(linkedMemberIds)].sort()
  // Best-effort (hotfix 500 /seguimiento M6, ERROR 819037059): si en prod
  // falta la tabla 072 (`task_sheet_derived`) o falla la query, esto es un
  // miss — nunca un throw al Suspense (misma convención que buildDailyReport).
  let stored: Awaited<ReturnType<typeof getTaskSheetDerived>>
  try {
    stored = await getTaskSheetDerived(taskId)
  } catch (err) {
    console.warn(`[task-sheets] derived miss task=${taskId} (getTaskSheetDerived):`, err)
    stored = undefined
  }
  if (stored) {
    const payload = parseSheetDerivedPayload(stored.payload)
    // Gate push-storm: payload reciente (ver `SHEET_DERIVED_FRESH_WINDOW_SECONDS`)
    // ⇒ servir directo, sin S1 ni heal ni fallback. El umbral y el roster se
    // siguen exigiendo; solo se saltea la verificación EXTRA (el sello
    // `computed_at >= lastSyncedAt` no aplica acá a propósito: los pushes no-op
    // estampan `last_synced_at` sin cambiar datos, y el payload reciente ya los
    // contiene por el invariante del writer).
    if (
      payload !== null &&
      payload.gapThresholdSeconds === gapThresholdSeconds &&
      stored.gap_threshold_seconds === gapThresholdSeconds &&
      payloadToleranceSeconds(payload) === maxGapToleranceSeconds &&
      sameStringSet(memberIds, payload.memberIds) &&
      isSheetDerivedFreshByWallClock(stored.computed_at)
    ) {
      const gated = derivedEntryFromPayload(payload)
      sheetDerivedCache.set(taskId, gated)
      return gated
    }
    const fresh =
      payload !== null &&
      payload.gapThresholdSeconds === gapThresholdSeconds &&
      stored.gap_threshold_seconds === gapThresholdSeconds &&
      payloadToleranceSeconds(payload) === maxGapToleranceSeconds &&
      sameStringSet(memberIds, payload.memberIds) &&
      (!lastSyncedAt || stored.computed_at >= lastSyncedAt)
    if (fresh && payload) {
      const entry = derivedEntryFromPayload(payload)
      // S1: el sello no alcanza — filas que entraron sin recompute dejan el
      // payload "fresco" por sello pero rancio por contenido (header 0m sobre
      // cards accionables). Chequeo barato en memoria (sin queries): si el
      // contenido difiere se cae al fallback, que recalcula y sanea de paso.
      // Los grupos capados (5) no son comparables y se saltean.
      if (findStaleGapDetailDates(entry.gapDetails, entry.stats, new Set(memberIds), 5).length === 0) {
        sheetDerivedCache.set(taskId, entry)
        return entry
      }
    }
  }

  // Recompute best-effort (hotfix 500 /seguimiento M6): busy, cobertura,
  // heal y persist son opcionales — ante error se sirven stats+detalles sin
  // busy/cobertura (histórico), nunca un throw al Suspense.
  try {
    const [links, allRows] = await Promise.all([listTaskSheetMembers(taskId), listAllSheetRows(taskId)])
    const stats = await listStatsAllTime(
      taskId,
      links.map((link) => link.memberId),
    )
    let busyByMemberDate = new Map<string, BusyInterval[]>()
    try {
      busyByMemberDate = await buildBusyIndex(allRows)
    } catch (err) {
      console.warn(`[task-sheets] derived sin busy task=${taskId}:`, err)
    }
    // S1: el fallback recalculaba huecos SIN cobertura (los servía sin marcar
    // mientras el stat ya los excluía) y SIN sanar stats viejos (filas que
    // entraron sin recompute). Pipeline compartido con el writer + saneado
    // best-effort para que el header sume lo mismo que las cards pintan.
    // (`memberIds` ya trae los linkeados ordenados, validado contra el payload.)
    const rawDetails = buildGapDetails(allRows, BACHE_MIN_SECONDS, busyByMemberDate, Infinity)
    const gapDates = [...new Set([...rawDetails.values()].flatMap((byDate) => [...byDate.keys()]))].sort()
    if (gapDates.length > 0) {
      try {
        markGapDetailsCoverage(
          rawDetails,
          await loadSheetCoverageForMembers(taskId, memberIds, gapDates),
        )
      } catch (err) {
        console.warn(`[task-sheets] derived sin cobertura task=${taskId}:`, err)
      }
    }
    let entryStats = stats
    try {
      const staleDates = findStaleGapDetailDates(rawDetails, stats, new Set(memberIds))
      if (staleDates.length > 0 && (await healStaleGapDetailDates(taskId, staleDates))) {
        const patched = await listStatsByDates(taskId, staleDates)
        const patchedKeys = new Set(patched.map((stat) => `${stat.memberId}|${stat.date}|${stat.result}`))
        entryStats = [
          ...stats.filter((stat) => !patchedKeys.has(`${stat.memberId}|${stat.date}|${stat.result}`)),
          ...patched,
        ].sort(compareStats)
      }
    } catch (err) {
      console.warn(`[task-sheets] derived sin heal task=${taskId}:`, err)
      entryStats = stats
    }
    const entry: SheetDerivedCacheEntry = {
      at: Date.now(),
      stats: entryStats,
      gapDetails: capGapDetails(rawDetails, 5),
      intensity: buildIntensityFromWindows(buildTaskWindows(allRows), entryStats, maxGapToleranceSeconds),
    }
    sheetDerivedCache.set(taskId, entry)
    // Poblar/refrescar el payload con el sello actual (el render no conoce el
    // sello del sync: se usa "ahora", que es >= lastSyncedAt leído).
    // `persistTaskSheetDerived` ya es best-effort interno (nunca throwea).
    await persistTaskSheetDerived(
      taskId,
      payloadFromEntry(entry, gapThresholdSeconds, memberIds, maxGapToleranceSeconds),
      new Date().toISOString(),
    )
    return entry
  } catch (err) {
    // Último recurso: filas/stats inaccesibles (M6 = 106k filas) — servir
    // stats históricos sin detalles antes que un 500 del Suspense.
    console.warn(`[task-sheets] derived fallback task=${taskId}:`, err)
    try {
      const stats = await listStatsAllTime(taskId, [...memberIds])
      const entry: SheetDerivedCacheEntry = {
        at: Date.now(),
        stats,
        gapDetails: new Map(),
        intensity: new Map(),
      }
      sheetDerivedCache.set(taskId, entry)
      return entry
    } catch {
      const entry: SheetDerivedCacheEntry = {
        at: Date.now(),
        stats: [],
        gapDetails: new Map(),
        intensity: new Map(),
      }
      return entry
    }
  }
}

/**
 * Fechas cerradas [desde, hasta] para la rama scoped de `getTaskSheetView`
 * (hotfix scope-fecha 2026-09-17): rango chico (≤7 días) → las fechas
 * exactas (para `listSheetRowsByDates` + `listStatsByDates`, sin tocar el
 * histórico — en M6 ~106k filas para 1 día); rango grande/inválido → null
 * (path viejo). YYYY-MM-DD lexicográfico, misma expansión que
 * `SheetDetailSection` (≤7) y que el writer (guard 8).
 */
export function scopedSheetRangeDates(desde: string, hasta: string): string[] | null {
  if (!desde || !hasta || desde > hasta) return null
  const rangeDates: string[] = []
  let cursor = desde
  let guard = 0
  while (cursor <= hasta && guard < 8) {
    rangeDates.push(cursor)
    // Suma 1 día ISO sin dependencias (YYYY-MM-DD lexicográfico).
    const parts = cursor.split("-").map(Number)
    const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1))
    cursor = d.toISOString().slice(0, 10)
    guard += 1
  }
  if (rangeDates.length === 0 || rangeDates.length > 7 || cursor <= hasta) return null
  return rangeDates
}

/** Explicit lifetime: one sheet section, never a cross-request cache. */
export function createSheetReadContext() {
  const reads = new Map<string, Promise<unknown>>()
  return {
    read<T>(key: string, load: () => Promise<T>): Promise<T> {
      let value = reads.get(key)
      if (!value) {
        value = load()
        reads.set(key, value)
        void value.catch(() => { if (reads.get(key) === value) reads.delete(key) })
      }
      return value as Promise<T>
    },
    forget(key: string) { reads.delete(key) },
    coverage: [] as Array<{ taskId: string; members: Set<string>; dates: Set<string>; value: Map<string, ReadonlyArray<ExternalWorkInterval>> }>,
  }
}
export type SheetReadContext = ReturnType<typeof createSheetReadContext>
// Server-only metadata; meetings are not added to the client payload.
const reportBusy = new WeakMap<TaskSheetView, Map<string, BusyInterval[]>>()
export function getTaskSheetReportBusy(detail: TaskSheetView) { return reportBusy.get(detail) }

export async function getTaskSheetView(
  viewer: SheetViewer,
  taskId: string,
  celula?: string | null,
  options?: { unscoped?: boolean; desde?: string; hasta?: string; globalRoster?: boolean; readContext?: SheetReadContext },
): Promise<TaskSheetView> {
  const context = options?.readContext
  const read = <T>(key: string, load: () => Promise<T>): Promise<T> => context ? context.read(key, load) : load()
  const task = await read(`task:${taskId}`, () => getTaskById(taskId))
  if (!task) throw new Error("Tarea no encontrada.")
  // Sin guard de `sheetUrl`: esta vista se arma con `task_sheet_rows`, no con la
  // hoja. Una planilla push-only (sin URL vinculada — p.ej. una hoja privada
  // empujada por Apps Script) tiene filas y debe poder verse igual.
  const [links, globalMembers] = await Promise.all([read(`links:${taskId}`, () => listTaskSheetMembers(taskId)), read("roster", () => listMembersGlobalWithPerson())])
  const byId = new Map(globalMembers.map((member) => [member.id, member]))
  // Resolución GLOBAL de nombres: people.display_name ?? members.name — los
  // miembros de otras células dejan de verse como "Miembro eliminado".
  const memberNameOf = (memberId: string): string =>
    byId.get(memberId)?.displayName ?? byId.get(memberId)?.name ?? "Miembro eliminado"

  // Roster scoped por rol: el supervisor ve SOLO su gente (user_id propio)
  // cuando NO hay filtro de célula; si pide una célula explícita (suya o de
  // otro supervisor), ve los users de ESA célula — la tarea es general y el
  // supervisor puede mirar otras células. La PM ve todos los links — incluso
  // huérfanos (member borrado → fallback "Miembro eliminado", útil para
  // higiene de datos). Stats/gaps/windows se construyen SOLO sobre los
  // visibleIds; el roster vacío es un empty state válido, no un error.
  //
  // `unscoped`: trae TODOS los members y stats de la tarea sin filtrar por
  // rol — la vista de tarea lo usa para que el cambio de célula sea
  // 100% client-side (sin round-trip); el cliente aplica el filtro visual.
  const visibleIds = new Set<string>()
  for (const member of globalMembers) {
    if (!options?.unscoped && !options?.globalRoster && viewer.role === "supervisor" && !celula && member.userId !== viewer.id) continue
    if (celula && member.celula !== celula) continue
    visibleIds.add(member.id)
  }

  // `visibleIds` ya contiene la lógica por rol: supervisor sin célula → solo
  // su gente; PM sin célula → todos; con célula (cualquier rol) → solo esa
  // célula. La PM sin filtro además conserva los links huérfanos (member
  // borrado → "Miembro eliminado") para higiene de datos; con ?celula= solo
  // los members reales de esa célula. En modo unscoped se filtran TODOS los
  // links por visibleIds (que incluye a todos los members reales).
  const viewMembers = (options?.unscoped
    ? links.filter((link) => visibleIds.has(link.memberId))
    : celula
      ? links.filter((link) => visibleIds.has(link.memberId))
      : viewer.role === "supervisor"
        ? links.filter((link) => visibleIds.has(link.memberId))
        : links
  ).map((link) => ({
    ...link,
    memberName: memberNameOf(link.memberId),
    celula: byId.get(link.memberId)?.celula ?? null,
    picture: byId.get(link.memberId)?.picture ?? null,
  }))

  // Todas las células del roster (sin el filtro del viewer) — el selector
  // de la UI las ofrece todas; el supervisor por default mira la suya.
  const celulas = [...new Set(links.map((link) => byId.get(link.memberId)?.celula).filter((c): c is string => Boolean(c)))].sort(
    (a, b) => a.localeCompare(b, "es"),
  )

  // Fast path unscoped (vista de tarea y /seguimiento): los insumos pesados
  // (escaneo de todas las filas + gaps + busy index + intensidad) vienen del
  // cache TTL; por request solo se reconstruyen los maps livianos.
  if (options?.unscoped && !celula) {
    const derived = await getSheetDerivedCached(
      taskId,
      task.gapThresholdSeconds,
      task.maxGapToleranceSeconds,
      task.lastSyncedAt,
      links.map((link) => link.memberId),
    )
    const elapsed = new Map<string, Map<string, DayElapsed>>()
    const gaps = new Map<string, Map<string, TaskDayStat>>()
    for (const stat of derived.stats) {
      if (stat.result === "done" && stat.rowsWithElapsed && stat.rowsWithElapsed > 0 && stat.avgElapsedSeconds != null) {
        let byDate = elapsed.get(stat.memberId)
        if (!byDate) {
          byDate = new Map()
          elapsed.set(stat.memberId, byDate)
        }
        byDate.set(stat.date, {
          avgElapsedSeconds: stat.avgElapsedSeconds,
          minElapsedSeconds: stat.minElapsedSeconds ?? stat.avgElapsedSeconds,
          maxElapsedSeconds: stat.maxElapsedSeconds ?? stat.avgElapsedSeconds,
          rowsWithElapsed: stat.rowsWithElapsed,
        })
      }
      if (stat.result === "done" && ((stat.gapCount ?? 0) > 0 || (stat.coverageStart && stat.coverageEnd))) {
        let byDate = gaps.get(stat.memberId)
        if (!byDate) {
          byDate = new Map()
          gaps.set(stat.memberId, byDate)
        }
        byDate.set(stat.date, stat)
      }
    }
    return {
      task,
      members: viewMembers,
      stats: statsToMatrix(derived.stats),
      elapsed,
      gaps,
      gapDetails: derived.gapDetails,
      intensity: derived.intensity,
      celulas,
    }
  }

  // Scope-fecha (hotfix 2026-09-17, iniciativas 1 día): rango chico (≤7)
  // → SOLO desde/hasta (`listStatsByDates` + `listSheetRowsByDates` con
  // filtro visible en memoria — el índice (task_id, date) evita el escaneo
  // del histórico: en M6 ~106k filas para 1 día). Rango grande/sin fechas =
  // path viejo. `scopedDates` se reutiliza abajo en el heal (sin
  // `listStatsAllTime` cuando hay scope).
  const scopedDates =
    options?.desde && options?.hasta ? scopedSheetRangeDates(options.desde, options.hasta) : null
  const [stats, rowsForDetail] = await Promise.all([
    ((): Promise<TaskDayStat[]> => {
      if (scopedDates) {
        const visible = new Set(viewMembers.map((member) => member.memberId))
        return read(`stats:${taskId}:${scopedDates.join(",")}`, () => listStatsByDates(taskId, scopedDates)).then((all) =>
          all.filter((stat) => visible.has(stat.memberId)),
        )
      }
      return listStatsAllTime(taskId, viewMembers.map((member) => member.memberId))
    })(),
    // Solo los miembros VISIBLES (auditoría de reads 2026-09-16): antes se
    // leían TODAS las filas de la tarea y se filtraban acá, pagando el escaneo
    // completo para después descartarlo. Mismo WHERE+ORDER que el filtro
    // (mismas filas, mismo orden) — ver `listSheetRowsByMembers`. Con scope
    // de fechas: tarea+fechas indexadas y filtro visible en memoria (mismas
    // filas y mismo orden que `listSheetRowsByMembers` ∩ rango).
    ((): Promise<TaskSheetRow[]> => {
      if (scopedDates) {
        const visible = new Set([...visibleIds])
        return read(`rows:${taskId}:${scopedDates.join(",")}`, () => listSheetRowsByDates(taskId, scopedDates)).then((all) =>
          all.filter((row) => visible.has(row.memberId)),
        )
      }
      return listSheetRowsByMembers(taskId, [...visibleIds])
    })(),
  ])
  // Reuniones de Calendar de los miembros visibles (para que la vista de gaps
  // coincida con la BD — una reunión no es un bache).
  const busyKey = `busy:${taskId}:${[...new Set(rowsForDetail.map((row) => `${row.memberId}|${row.date}`))].sort().join(",")}`
  const busyByMemberDate = await read(busyKey, () => buildBusyIndex(rowsForDetail, globalMembers))
  // S1 (rama scoped): mismo pipeline que el writer y que el fast path —
  // cobertura marcada + flex + saneado best-effort de stats viejos.
  const scopedMemberIds = viewMembers.map((member) => member.memberId)
  // Extracción floor-0 (rework-baches 2026-09-24): UNA extracción sirve al
  // detalle servido (>= 10 min, el mismo conjunto que el viejo
  // `buildGapDetails(rows, 600, ...)`), a las pausas contadas (exceso +
  // bache) y a los buckets canónicos de exceso — mismas filas, mismo busy,
  // 0 queries nuevas. Los micros (<= tolerancia) y los cubiertos nunca
  // cuentan (ver `countCountedPauses`).
  const allDetails = buildGapDetails(rowsForDetail, 0, busyByMemberDate, Infinity, 0)
  // Modelo baches-overtime-in-tarea 2026-09-30 (INTRA `net−M` + INTER `G`
  // completos): la extracción intra (cortitos + baches) se computa UNA vez y
  // la comparten el header (`pauseTotals`), la carga de cobertura y el fold de
  // exceso — mismas ventanas, mismo M, mismo covered, así el header cierra con
  // los buckets y con la timeline unificada (que emite el mismo remanente
  // intra como gap del stream canónico).
  const intraTolerance = resolveIntraToleranceSeconds(task.maxGapToleranceSeconds)
  const intraRanges = buildIntraExcessRanges(rowsForDetail, intraTolerance, busyByMemberDate)
  const intraBaches = buildIntraBacheDetails(rowsForDetail, intraTolerance, busyByMemberDate)
  const intraWindows = intraBacheWindowsByMemberDate(intraBaches)
  // Cobertura de los días con señal: huecos INTER y piezas INTRA (un día con
  // SOLO intra también necesita su cobertura — antes quedaba sin cargar).
  const allGapDates = [
    ...new Set([
      ...[...allDetails.values()].flatMap((byDate) => [...byDate.keys()]),
      ...memberDateKeys(intraRanges).map((key) => key.split("|")[1]!),
      ...memberDateKeys(intraBaches).map((key) => key.split("|")[1]!),
    ]),
  ].sort()
  let coverageByMemberDate = new Map<string, ReadonlyArray<ExternalWorkInterval>>()
  if (allGapDates.length > 0) {
    const shared = context?.coverage.find((entry) => entry.taskId === taskId && scopedMemberIds.every((id) => entry.members.has(id)) && allGapDates.every((date) => entry.dates.has(date)))
    if (shared) {
      const members = new Set(scopedMemberIds)
      const dates = new Set(allGapDates)
      coverageByMemberDate = new Map([...shared.value].filter(([key]) => {
        const [member, date] = key.split("|")
        return members.has(member) && dates.has(date)
      }))
    } else {
      coverageByMemberDate = await loadSheetCoverageForMembers(taskId, scopedMemberIds, allGapDates, globalMembers)
      context?.coverage.push({ taskId, members: new Set(scopedMemberIds), dates: new Set(allGapDates), value: coverageByMemberDate })
    }
    markGapDetailsCoverage(allDetails, coverageByMemberDate)
  }
  const coverageSec = externalCoverageToSec(coverageByMemberDate)
  const { isCoveredExternal, isCoveredRange } = intraCoveragePredicates(coverageSec, intraWindows)
  // Ventanas INTRA con su veredicto de cobertura (fuente ÚNICA: el header, el
  // descuento de justificación y — desde la auditoría de promedios/badges
  // 2026-09-30 — las ventanas canónicas de `bacheWindows`).
  const intraBacheWindows = intraBacheWindowsForJustification(intraBaches, isCoveredExternal)
  // Detalle servido (>= 10 min, con covered marcado para el gris de la UI) +
  // agregados contados + ventanas de bache sin capar (para que los totales
  // canónicos no subcuenten días con > 5 baches).
  const rawDetails = new Map<string, Map<string, TaskGapDetail[]>>()
  const pauseTotals = new Map<string, Map<string, SheetPauseTotals>>()
  const bacheWindows = new Map<string, Map<string, TaskGapDetail[]>>()
  // Unión de días con hueco INTER y/o pieza INTRA: un día con SOLO intra (una
  // fila larga sin huecos entre filas) no aparece en `allDetails`, así que el
  // recorrido viejo nunca lo visitaba y su pausa quedaba fuera del header.
  const countedKeys = [
    ...new Set([...memberDateKeys(allDetails), ...memberDateKeys(intraRanges), ...memberDateKeys(intraBaches)]),
  ]
  for (const key of countedKeys) {
    const [memberId, date] = key.split("|")
    const gaps = allDetails.get(memberId)?.get(date) ?? []
    const counted = countCountedPauses(
      [
        ...gaps.map((gap) => {
          // Período por inicio ART (el `from` de planilla es wall-clock local):
          // el desglose de "libres" del header necesita la misma asignación
          // que el audit del modal (null = fuera de ambos períodos, undefined =
          // el stamp no parsea).
          const fromSec = parseBacheDaySeconds(gap.from)
          return {
            seconds: gap.seconds,
            covered: (gap.coveredBy?.length ?? 0) > 0,
            period: fromSec === null ? undefined : excessPeriodOfSecondsOfDay(fromSec),
          }
        }),
        ...intraCountedPauseInputs(memberId, date, intraRanges, intraBaches, isCoveredExternal, isCoveredRange),
      ],
      task.maxGapToleranceSeconds,
    )
    if (counted.count > 0) {
      let byDateTotals = pauseTotals.get(memberId)
      if (!byDateTotals) {
        byDateTotals = new Map()
        pauseTotals.set(memberId, byDateTotals)
      }
      byDateTotals.set(date, counted)
    }
    const served = gaps.filter((gap) => gap.seconds >= BACHE_MIN_SECONDS)
    if (served.length > 0) {
      let byDateServed = rawDetails.get(memberId)
      if (!byDateServed) {
        byDateServed = new Map()
        rawDetails.set(memberId, byDateServed)
      }
      byDateServed.set(date, served)
    }
    // Ventanas canónicas de bache del día: huecos INTER descubiertos (>= 10 min)
    // MÁS el bache INTRA (`net − M >= 600`) NO cubierto. Sin el intra, la
    // columna "Bache", el stacked "Trabajo vs baches", el total del día y el
    // PROMEDIO que clasifica el badge "Bache alto/ muy alto" de /seguimiento
    // quedaban en 0 mientras el header de la hoja, la timeline unificada, el
    // donut y el overview canónico pintaban el remanente (auditoría de
    // promedios/badges 2026-09-30). Dedupe por ventana: una copia duplicada del
    // origen con la MISMA (from, to) jamás suma dos veces (mismo criterio que el
    // writer).
    const canonicalBaches = new Map<string, TaskGapDetail>()
    for (const gap of [
      ...served.filter((gap) => (gap.coveredBy?.length ?? 0) === 0),
      ...(intraBacheWindows.get(memberId)?.get(date) ?? []).filter(
        (gap) => (gap.coveredBy?.length ?? 0) === 0,
      ),
    ]) {
      canonicalBaches.set(`${gap.from}|${gap.to}`, gap)
    }
    if (canonicalBaches.size > 0) {
      let byDateBaches = bacheWindows.get(memberId)
      if (!byDateBaches) {
        byDateBaches = new Map()
        bacheWindows.set(memberId, byDateBaches)
      }
      byDateBaches.set(date, [...canonicalBaches.values()])
    }
  }
  // Buckets canónicos de exceso (misma extracción, partición y cobertura que
  // el overview/writer: `buildExcessRangesByMemberDate` + acumulador cortito
  // con gate por hueco + tope 1 h — ver `persistSheetExcessBuckets`).
  const excessBuckets = accumulateCortitoBucketsByMemberDate(
    buildExcessRangesByMemberDate(allDetails, busyByMemberDate, intraTolerance, intraRanges, intraWindows),
    {
      // Sin piso M: los rangos llegan pre-clasificados (inter + remanente intra).
      isCovered: isCoveredRange,
    },
  )
  let scopedStats = stats
  const expectedStatGaps = computeSheetStatGaps(task, rowsForDetail, busyByMemberDate, coverageByMemberDate)
  const scopedStale = findStaleSheetStatDates(expectedStatGaps, stats, new Set(scopedMemberIds))
  // Gate push-storm (misma ventana que el fast path): con el derivado recién
  // computado el heal en lectura solo re-escribiría lo que el writer ya dejó
  // fresco — se saltea (best-effort: ante cualquier duda se sanea igual que
  // siempre). Solo se exige el umbral vigente, no el roster (esta rama puede
  // ser un subconjunto visible de los links).
  let scopedDerivedFresh = false
  if (scopedStale.length > 0) {
    try {
      const scopedStored = await getTaskSheetDerived(taskId)
      const scopedPayload = scopedStored ? parseSheetDerivedPayload(scopedStored.payload) : null
      scopedDerivedFresh =
        !!scopedStored &&
        scopedStored.gap_threshold_seconds === task.gapThresholdSeconds &&
        scopedPayload !== null &&
        payloadToleranceSeconds(scopedPayload) === task.maxGapToleranceSeconds &&
        isSheetDerivedFreshByWallClock(scopedStored.computed_at)
    } catch {
      scopedDerivedFresh = false
    }
  }
  // A new input generation must not join a repair computed from different
  // rows, meetings or cross-source evidence. Hash only when repair is needed.
  const repairFingerprint = scopedStale.length > 0 && !scopedDerivedFresh
    ? createHash("sha256").update(JSON.stringify([
        rowsForDetail.map((row) => [row.memberId, row.date, row.result, row.timestampStart, row.timestampEnd, row.elapsedSeconds, row.sortOrder, row.productId]),
        [...busyByMemberDate], [...coverageByMemberDate],
      ])).digest("hex")
    : undefined
  if (scopedStale.length > 0 && !scopedDerivedFresh && (await healStaleGapDetailDates(taskId, scopedStale, repairFingerprint))) {
    if (scopedDates) context?.forget(`stats:${taskId}:${scopedDates.join(",")}`)
    scopedStats = scopedDates
      ? await listStatsByDates(taskId, scopedDates).then((all) => {
          const visible = new Set(scopedMemberIds)
          return all.filter((stat) => visible.has(stat.memberId))
        })
      : await listStatsAllTime(taskId, scopedMemberIds)
  }
  const gapDetails = capGapDetails(rawDetails, 5)

  // Build elapsed map: only "done" rows with time data.
  const elapsed = new Map<string, Map<string, DayElapsed>>()
  // Build gaps map: only "done" rows with gapCount > 0.
  const gaps = new Map<string, Map<string, TaskDayStat>>()
  for (const stat of scopedStats) {
    if (stat.result === "done" && stat.rowsWithElapsed && stat.rowsWithElapsed > 0 && stat.avgElapsedSeconds != null) {
      let byDate = elapsed.get(stat.memberId)
      if (!byDate) {
        byDate = new Map()
        elapsed.set(stat.memberId, byDate)
      }
      byDate.set(stat.date, {
        avgElapsedSeconds: stat.avgElapsedSeconds,
        minElapsedSeconds: stat.minElapsedSeconds ?? stat.avgElapsedSeconds,
        maxElapsedSeconds: stat.maxElapsedSeconds ?? stat.avgElapsedSeconds,
        rowsWithElapsed: stat.rowsWithElapsed,
      })
    }
    // Build gaps/coverage map: every "done" day WITH coverage (start/end)
    // — even when gapCount is 0, so the timeline shows continuous work.
    if (stat.result === "done" && ((stat.gapCount ?? 0) > 0 || (stat.coverageStart && stat.coverageEnd))) {
      let byDate = gaps.get(stat.memberId)
      if (!byDate) {
        byDate = new Map()
        gaps.set(stat.memberId, byDate)
      }
      byDate.set(stat.date, stat)
    }
  }

  const detail: TaskSheetView = {
    task,
    members: viewMembers,
    stats: statsToMatrix(scopedStats),
    elapsed,
    gaps,
    gapDetails,
    intensity: buildIntensityFromWindows(buildTaskWindows(rowsForDetail), scopedStats, task.maxGapToleranceSeconds),
    celulas,
    pauseTotals,
    excessBuckets,
    bacheWindows,
    intraBacheWindows,
    reportRows: rowsForDetail,
    reportCoverage: coverageByMemberDate,
  }
  reportBusy.set(detail, busyByMemberDate)
  return detail
}

/**
 * Ventanas de trabajo de UN miembro en fechas concretas, para la timeline
 * del detalle expandido (bajo demanda: el payload principal ya no embarca
 * todas las ventanas del histórico). Fechas pequeñas (≤ un mes de días con
 * cobertura), una query indexada por (task_id, date) Y miembro
 * (`listSheetRowsByMemberAndDates`: mismo WHERE+ORDER que
 * `listSheetRowsByDates` más `AND member_id = ?`, así el resultado para el
 * miembro es idéntico al filtro en memoria sin leer el día entero).
 */
export async function getTaskWindowsForDates(
  taskId: string,
  memberId: string,
  dates: string[],
): Promise<Map<string, TaskWindow[]>> {
  if (dates.length === 0) return new Map()
  const rows = await listSheetRowsByMemberAndDates(taskId, memberId, dates)
  const windowsByMemberDate = buildTaskWindows(rows)
  return windowsByMemberDate.get(memberId) ?? new Map()
}

/**
 * Neto de pausas + exceso justificado de UN (task, member) en fechas
 * concretas (cierre del residual de `/tasks/[id]` 2026-09-25): la vista
 * unscoped (histórico) no trae `pauseTotals` y el header quedaba en
 * bache-only legacy — este fetch chico (UNA llamada por miembro expandido,
 * acotada a sus días con cobertura, nunca N por gap/día) calcula lo contado
 * con la MISMA matemática que la rama scoped (`buildGapDetails` floor-0 +
 * cobertura + `countCountedPauses` con período por inicio) y suma el exceso
 * justificado apilado por día (`listActiveExcessForTaskMember`, anclaje
 * propio 083). El header capea al exceso neto (ver `pendingTaskDayLibres`).
 *
 * Server-only (lee filas + justificaciones). El caller serializa a arrays.
 */
export async function getTaskMemberPauseNetForDates(
  taskId: string,
  memberId: string,
  dates: string[],
): Promise<{
  pauseTotals: Map<string, SheetPauseTotals>
  justifiedExcess: Map<string, number>
  /** Ventanas intra de bache del (miembro, fechas) para el descuento del header. */
  intraBacheWindows: Map<string, Map<string, TaskGapDetail[]>>
}> {
  const pauseTotals = new Map<string, SheetPauseTotals>()
  const justifiedExcess = new Map<string, number>()
  const emptyIntra = new Map<string, Map<string, TaskGapDetail[]>>()
  if (dates.length === 0 || !taskId || !memberId) {
    return { pauseTotals, justifiedExcess, intraBacheWindows: emptyIntra }
  }
  const task = await getTaskById(taskId)
  if (!task) return { pauseTotals, justifiedExcess, intraBacheWindows: emptyIntra }
  const rows = await listSheetRowsByMemberAndDates(taskId, memberId, dates)
  if (rows.length === 0) return { pauseTotals, justifiedExcess, intraBacheWindows: emptyIntra }
  const busyByMemberDate = await buildBusyIndex(rows)
  const allDetails = buildGapDetails(rows, 0, busyByMemberDate, Infinity, 0)
  // Modelo baches-overtime-in-tarea 2026-09-30: el header suma también el
  // remanente INTRA (`net − M`), con las mismas ventanas/predicados que el
  // fold de exceso de la rama scoped.
  const intraTolerance = resolveIntraToleranceSeconds(task.maxGapToleranceSeconds)
  const intraRanges = buildIntraExcessRanges(rows, intraTolerance, busyByMemberDate)
  const intraBaches = buildIntraBacheDetails(rows, intraTolerance, busyByMemberDate)
  const intraWindows = intraBacheWindowsByMemberDate(intraBaches)
  let coverageByMemberDate = new Map<string, ReadonlyArray<ExternalWorkInterval>>()
  try {
    coverageByMemberDate = await loadSheetCoverageForMembers(taskId, [memberId], dates)
  } catch {
    coverageByMemberDate = new Map()
  }
  const { isCoveredExternal, isCoveredRange } = intraCoveragePredicates(
    externalCoverageToSec(coverageByMemberDate),
    intraWindows,
  )
  const countedKeys = [
    ...new Set([...memberDateKeys(allDetails), ...memberDateKeys(intraRanges), ...memberDateKeys(intraBaches)]),
  ]
  for (const key of countedKeys) {
    const [keyMember, date] = key.split("|")
    if (keyMember !== memberId) continue
    const gaps = allDetails.get(memberId)?.get(date) ?? []
    const coverage = coverageByMemberDate.get(key)
    const uncovered = coverage && coverage.length > 0
      ? gaps.filter((gap) => {
          const fromMs = parseSheetTimestampMs(gap.from)
          const toMs = parseSheetTimestampMs(gap.to)
          if (fromMs === null || toMs === null) return true
          return externalCoverNames(fromMs, toMs, coverage).length === 0
        })
      : gaps
    // Misma asignación de período que la rama scoped (inicio ART; null =
    // fuera de ambos períodos, neto sin bucket ni justificable).
    const counted = countCountedPauses(
      [
        ...uncovered.map((gap) => {
          const fromSec = parseBacheDaySeconds(gap.from)
          return {
            seconds: gap.seconds,
            covered: false,
            period: fromSec === null ? undefined : excessPeriodOfSecondsOfDay(fromSec),
          }
        }),
        ...intraCountedPauseInputs(memberId, date, intraRanges, intraBaches, isCoveredExternal, isCoveredRange),
      ],
      task.maxGapToleranceSeconds,
    )
    if (counted.count > 0) pauseTotals.set(date, counted)
  }
  // Ventanas intra del on-demand (misma razón que en la vista: el header tiene
  // que poder descontar la justificación de un intra).
  const intraBacheWindows = intraBacheWindowsForJustification(intraBaches, isCoveredExternal)
  const sorted = [...dates].sort()
  try {
    const active = await listActiveExcessForTaskMember(taskId, memberId, sorted[0], sorted[sorted.length - 1])
    for (const row of active) {
      if (!row.excessDate || !row.excessPeriod) continue
      const seconds = Math.max(0, Math.round(Number(row.minutes) * 60))
      if (seconds <= 0) continue
      justifiedExcess.set(row.excessDate, (justifiedExcess.get(row.excessDate) ?? 0) + seconds)
    }
  } catch {
    // Best-effort: sin justificaciones el header muestra el bruto.
  }
  return { pauseTotals, justifiedExcess, intraBacheWindows }
}

/**
 * Pausas contadas de TODOS los miembros en [desde, hasta] en UN solo escaneo
 * acotado (cierre del residual `/tasks/[id]` sin alcance 2026-09-25): la vista
 * unscoped no trae `pauseTotals` y el chip quedaba en bache-only legacy — este
 * bulk calcula lo contado con la MISMA matemática que la rama scoped y que
 * `getTaskMemberPauseNetForDates` (`buildGapDetails` floor-0 + cobertura +
 * `countCountedPauses` con período por inicio ART), pero en UNA pasada para
 * todos los miembros (nunca N queries por miembro).
 *
 * Acotación: MISMO rango que ya carga la vista (min/max de los stats servidos,
 * igual que `getActiveExcessForRange` en la page). Rango chico (<= 92 días) →
 * seek indexado `listSheetRowsByDates` (task_id, date); rango grande → UN scan
 * por miembros `listSheetRowsByMembers` filtrado en memoria (mismo costo que la
 * vista ya paga vía derivado). Cobertura y busy en batch (no N+1).
 *
 * Server-only. Best-effort en cobertura/busy como la rama scoped: si la
 * lectura base falla el caller hace fail-open a legacy (pauseTotals undefined).
 */
export async function getTaskPauseTotalsForRange(
  taskId: string,
  memberIds: string[],
  desde: string,
  hasta: string,
): Promise<{
  pauseTotals: Map<string, Map<string, SheetPauseTotals>>
  /**
   * Ventanas intra de bache del rango (para el descuento del header, misma
   * razón que `TaskSheetView.intraBacheWindows` — auditoría 2026-09-30).
   */
  intraBacheWindows: Map<string, Map<string, TaskGapDetail[]>>
}> {
  const empty: {
    pauseTotals: Map<string, Map<string, SheetPauseTotals>>
    intraBacheWindows: Map<string, Map<string, TaskGapDetail[]>>
  } = { pauseTotals: new Map(), intraBacheWindows: new Map() }
  const uniqMembers = [...new Set(memberIds.filter(Boolean))]
  if (!taskId || uniqMembers.length === 0 || !desde || !hasta || desde > hasta) return empty
  const task = await getTaskById(taskId)
  if (!task) return empty
  const visible = new Set(uniqMembers)
  // Días del rango para decidir el path (sin enumerar de más: guard 400).
  const rangeDates: string[] = []
  {
    let cursor = desde
    let guard = 0
    while (cursor <= hasta && guard < 400) {
      rangeDates.push(cursor)
      const parts = cursor.split("-").map(Number)
      const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1))
      cursor = d.toISOString().slice(0, 10)
      guard += 1
    }
    // Rango absurdo (> 400 días): acota a lo visible reciente (últimos 92 días
    // del rango pedido, que cubre daily/weekly/monthly sin N queries).
    if (cursor <= hasta) {
      const tail = rangeDates.slice(-92)
      rangeDates.length = 0
      rangeDates.push(...tail)
    }
  }
  const useIndexed = rangeDates.length > 0 && rangeDates.length <= 92
  const rows = useIndexed
    ? (await listSheetRowsByDates(taskId, rangeDates)).filter((row) => visible.has(row.memberId))
    : (await listSheetRowsByMembers(taskId, uniqMembers)).filter((row) => row.date >= desde && row.date <= hasta)
  if (rows.length === 0) return empty
  const busyByMemberDate = await buildBusyIndex(rows)
  const allDetails = buildGapDetails(rows, 0, busyByMemberDate, Infinity, 0)
  // Modelo baches-overtime-in-tarea 2026-09-30: el header suma también el
  // remanente INTRA (`net − M`), mismas ventanas/predicados que la rama scoped.
  const intraTolerance = resolveIntraToleranceSeconds(task.maxGapToleranceSeconds)
  const intraRanges = buildIntraExcessRanges(rows, intraTolerance, busyByMemberDate)
  const intraBaches = buildIntraBacheDetails(rows, intraTolerance, busyByMemberDate)
  const intraWindows = intraBacheWindowsByMemberDate(intraBaches)
  const gapDates = [
    ...new Set([
      ...[...allDetails.values()].flatMap((byDate) => [...byDate.keys()]),
      ...memberDateKeys(intraRanges).map((key) => key.split("|")[1]!),
      ...memberDateKeys(intraBaches).map((key) => key.split("|")[1]!),
    ]),
  ]
    .filter((date) => date >= desde && date <= hasta)
    .sort()
  let coverageByMemberDate = new Map<string, ReadonlyArray<ExternalWorkInterval>>()
  if (gapDates.length > 0) {
    coverageByMemberDate = await loadSheetCoverageForMembers(taskId, uniqMembers, gapDates)
    markGapDetailsCoverage(allDetails, coverageByMemberDate)
  }
  const { isCoveredExternal, isCoveredRange } = intraCoveragePredicates(
    externalCoverageToSec(coverageByMemberDate),
    intraWindows,
  )
  const pauseTotals = new Map<string, Map<string, SheetPauseTotals>>()
  const countedKeys = [...new Set([...memberDateKeys(allDetails), ...memberDateKeys(intraRanges), ...memberDateKeys(intraBaches)])]
  // Ventanas intra del rango para el descuento del header (una sola pasada,
  // después el recorte por fecha/miembro visible).
  const intraBacheWindows = new Map<string, Map<string, TaskGapDetail[]>>()
  for (const [memberId, byDate] of intraBacheWindowsForJustification(intraBaches, isCoveredExternal)) {
    if (!visible.has(memberId)) continue
    const dates = [...byDate.entries()].filter(([date]) => date >= desde && date <= hasta)
    if (dates.length === 0) continue
    intraBacheWindows.set(memberId, new Map(dates))
  }
  for (const key of countedKeys) {
    const [memberId, date] = key.split("|")
    if (!visible.has(memberId)) continue
    if (date < desde || date > hasta) continue
    const gaps = allDetails.get(memberId)?.get(date) ?? []
    const counted = countCountedPauses(
      [
        ...gaps.map((gap) => {
          const fromSec = parseBacheDaySeconds(gap.from)
          return {
            seconds: gap.seconds,
            covered: (gap.coveredBy?.length ?? 0) > 0,
            period: fromSec === null ? undefined : excessPeriodOfSecondsOfDay(fromSec),
          }
        }),
        ...intraCountedPauseInputs(memberId, date, intraRanges, intraBaches, isCoveredExternal, isCoveredRange),
      ],
      task.maxGapToleranceSeconds,
    )
    if (counted.count > 0) {
      let byDateTotals = pauseTotals.get(memberId)
      if (!byDateTotals) {
        byDateTotals = new Map()
        pauseTotals.set(memberId, byDateTotals)
      }
      byDateTotals.set(date, counted)
    }
  }
  return { pauseTotals, intraBacheWindows }
}

/**
 * Miembros mapeados a la planilla de una tarea, con su nombre legible
 * (resolución global member→person). Lo usa el form de creación de
 * objetivos para los checkboxes de usuarios.
 */
export async function getTaskSheetMembers(
  taskId: string,
): Promise<Array<TaskSheetMember & { memberName: string }>> {
  const [links, globalMembers] = await Promise.all([listTaskSheetMembers(taskId), listMembersGlobalWithPerson()])
  const byId = new Map(globalMembers.map((member) => [member.id, member]))
  return links.map((link) => ({
    ...link,
    memberName: byId.get(link.memberId)?.displayName ?? byId.get(link.memberId)?.name ?? "Miembro eliminado",
  }))
}

// ---------------------------------------------------------------------------
// Task goals (objetivos de hoja, por usuario)
// ---------------------------------------------------------------------------

export type CreateTaskGoalInput = {
  taskId: string
  name: string
  target: number
  type: TaskGoal["type"]
  memberIds?: string[]
}

export async function createTaskGoal(userId: string, input: CreateTaskGoalInput): Promise<TaskGoal> {
  const target = Number(input.target)
  if (!Number.isFinite(target) || target <= 0) throw new Error("La meta debe ser un número mayor a cero.")
  if (!input.name.trim()) throw new Error("El nombre del objetivo es obligatorio.")
  const task = await getTaskById(input.taskId)
  if (!task || !task.sheetUrl) throw new Error("La tarea seleccionada no tiene hoja vinculada.")
  return insertTaskGoal(userId, {
    taskId: input.taskId,
    name: input.name.trim(),
    target,
    type: input.type,
    memberIds: input.memberIds,
  })
}

export async function archiveTaskGoal(userId: string, id: string): Promise<TaskGoal> {
  const goal = await setTaskGoalStatusRepo(userId, id, "archived")
  if (!goal) throw new Error("Objetivo no encontrado.")
  return goal
}

export async function deleteTaskGoal(userId: string, id: string): Promise<void> {
  if (!(await deleteTaskGoalRepo(userId, id))) throw new Error("Objetivo no encontrado.")
}

export type TaskGoalMemberRow = {
  memberId: string
  memberName: string
  done: number
  hardMatch: number
  softMatch: number
  notFound: number
  noMatch: number
  other: number
  target: number
  progressPct: number
  /** done − target: positivo = superado, negativo = falta. */
  delta: number
}

export type TaskGoalView = {
  goal: TaskGoal
  taskName: string
  period: { startDate: string; endDate: string }
  rows: TaskGoalMemberRow[]
}

/**
 * Progreso de un objetivo de hoja: por cada miembro mapeado a la tarea,
 * suma de conteos 'done' (+ desglose) dentro del período que define el tipo
 * del objetivo, anclado a la última fecha con datos (o a hoy si no hay).
 * El target es POR USUARIO.
 */
export async function getTaskGoalView(goal: TaskGoal): Promise<TaskGoalView> {
  const [task, links, globalMembers] = await Promise.all([
    getTaskById(goal.taskId),
    listTaskSheetMembers(goal.taskId),
    listMembersGlobalWithPerson(),
  ])
  const memberNameById = new Map(globalMembers.map((member) => [member.id, member]))

  // Filter members: if goal.memberIds is non-empty, only consider those members.
  const filteredLinks =
    goal.memberIds.length > 0
      ? links.filter((link) => goal.memberIds.includes(link.memberId))
      : links

  const memberIds = filteredLinks.map((link) => link.memberId)
  // Período: snapshot fijo si el objetivo tiene fechas (rollover diario);
  // si no, ancla dinámica a la última fecha con datos (goals pre-023).
  let period: { startDate: string; endDate: string }
  if (goal.startDate && goal.endDate) {
    period = { startDate: goal.startDate, endDate: goal.endDate }
  } else {
    const latestStat = await getLatestStatDate(goal.taskId, memberIds)
    const anchor = latestStat ?? todayISO()
    period = goalRangeForType(goal.type, anchor)
  }
  const stats = await listStatsInRange(
    goal.taskId,
    memberIds,
    period.startDate,
    period.endDate,
  )

  const totals = new Map<string, Partial<Record<SheetResult, number>>>()
  for (const stat of stats) {
    let memberTotals = totals.get(stat.memberId)
    if (!memberTotals) {
      memberTotals = {}
      totals.set(stat.memberId, memberTotals)
    }
    memberTotals[stat.result] = (memberTotals[stat.result] ?? 0) + stat.count
  }

  const rows: TaskGoalMemberRow[] = filteredLinks.map((link) => {
    const memberTotals = totals.get(link.memberId) ?? {}
    const done = memberTotals.done ?? 0
    return {
      memberId: link.memberId,
      memberName:
        memberNameById.get(link.memberId)?.displayName ??
        memberNameById.get(link.memberId)?.name ??
        "Miembro eliminado",
      done,
      hardMatch: memberTotals.hard_match ?? 0,
      softMatch: memberTotals.soft_match ?? 0,
      notFound: memberTotals.not_found ?? 0,
      noMatch: memberTotals.no_match ?? 0,
      other: memberTotals.other ?? 0,
      target: goal.target,
      progressPct: goal.target > 0 ? Math.round((done / goal.target) * 100) : 0,
      delta: done - goal.target,
    }
  })

  return {
    goal,
    taskName: task?.title ?? "Tarea",
    period: rows.length > 0 ? period : period,
    rows: rows.sort((a, b) => b.done - a.done),
  }
}

const memoGoals = cache((userId: string) => listTaskGoals(userId))

export async function getTaskGoals(userId: string): Promise<TaskGoal[]> {
  return memoGoals(userId)
}

export async function getTaskGoalViews(userId: string): Promise<TaskGoalView[]> {
  const goals = await getTaskGoals(userId)
  return Promise.all(goals.map((goal) => getTaskGoalView(goal)))
}

export type UpdateTaskGoalInput = {
  name?: string
  target?: number
  memberIds?: string[]
}

/** Edición del supervisor sobre un objetivo (nombre, meta y/o miembros). */
export async function updateTaskGoal(userId: string, id: string, patch: UpdateTaskGoalInput): Promise<TaskGoal> {
  if (patch.name !== undefined && !patch.name.trim()) throw new Error("El nombre del objetivo es obligatorio.")
  if (patch.target !== undefined && (!Number.isFinite(patch.target) || patch.target <= 0)) {
    throw new Error("La meta debe ser un número mayor a cero.")
  }
  if (patch.memberIds !== undefined && !Array.isArray(patch.memberIds)) {
    throw new Error("Los miembros asignados son inválidos.")
  }
  const goal = await updateTaskGoalRepo(userId, id, {
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.target !== undefined ? { target: patch.target } : {}),
    ...(patch.memberIds !== undefined ? { memberIds: patch.memberIds } : {}),
  })
  if (!goal) throw new Error("Objetivo no encontrado.")
  return goal
}

/**
 * Rollover diario de objetivos (cron 8am ART): archiva con snapshot de
 * período todo objetivo diario activo cuyo período ya venció y crea el
 * reemplazo del día con fechas fijas = hoy (queda "esperando limpio" hasta
 * el primer sync de las 9am).
 *
 * IDEMPOTENTE, incluso tras un corte a mitad de camino: el reemplazo de hoy
 * (fechas fijas = hoy) se detecta por su propia ventana y la corrida se saltea
 * ese objetivo entero, así que repetir el rollover el mismo día no duplica la
 * fila ni deja el día sin objetivo.
 */
export async function rolloverDailyGoals(): Promise<{ archived: number; created: number }> {
  const goals = await listAllActiveDailyGoals()
  const today = todayISO()
  let archived = 0
  let created = 0

  /**
   * ¿El reemplazo de hoy ya lo escribió una corrida anterior de este rollover?
   *
   * Predicado preciso a propósito: la ventana del reemplazo es fija
   * (`startDate = endDate = hoy`) y este rollover es el ÚNICO que escribe fechas
   * fijas (`createTaskGoal` nunca las manda), así que `startDate === hoy`
   * identifica al reemplazo sin ambigüedad.
   *
   * NO sirve el guard genérico "ya hay un objetivo activo sin vencer": con el
   * orden crear→archivar, en el momento del insert el objetivo VENCIDO todavía
   * está `active` (se archiva después), así que ese predicado lo tomaría como
   * vigente y bloquearía la fila legítima — y si su `endDate` es `null` (ancla
   * dinámica) el falso positivo es directo. `endDate >= hoy` descarta además
   * una ventana que arranca hoy pero ya terminó.
   */
  const hasTodayReplacement = (userId: string, taskId: string): boolean =>
    goals.some(
      (other) =>
        other.userId === userId &&
        other.taskId === taskId &&
        other.startDate === today &&
        (other.endDate ?? "") >= today,
    )

  for (const goal of goals) {
    // El reemplazo de hoy ya existe: no se re-inserta ni se archiva a sí mismo
    // (su período se calcula con ancla dinámica y se leería como vencido,
    // dejando el día sin objetivo).
    if (goal.startDate === today && (goal.endDate ?? "") >= today) continue

    // Mismo cálculo de período que getTaskGoalView (ancla dinámica).
    const links = await listTaskSheetMembers(goal.taskId)
    const memberIds =
      goal.memberIds.length > 0 ? goal.memberIds : links.map((link) => link.memberId)
    const latestStat = await getLatestStatDate(goal.taskId, memberIds)
    const period = goalRangeForType(goal.type, latestStat ?? today)

    // El período aún no venció (hoy o futuro): no se toca.
    if (period.endDate >= today) continue

    // U3a-2: el reemplazo se crea ANTES de archivar el vencido. Atomicidad no
    // es alcanzable desde acá (los repos de archivar/insertar abren cada uno su
    // propio handle; una transacción conjunta exigiría variantes con `tx` en
    // lib/db/repos/*, fuera de esta unidad), así que se invierte el orden: el
    // peor estado tras un corte entre las dos escrituras es "el reemplazo de hoy
    // ya activo + el vencido todavía activo", y la próxima corrida archiva el
    // vencido sin volver a insertar (ver `hasTodayReplacement`). El estado "día
    // sin objetivo activo" deja de existir, y el duplicado tampoco.
    if (!hasTodayReplacement(goal.userId, goal.taskId)) {
      await insertTaskGoal(goal.userId, {
        taskId: goal.taskId,
        name: goal.name,
        target: goal.target,
        type: goal.type,
        memberIds: goal.memberIds.length > 0 ? goal.memberIds : undefined,
        startDate: today,
        endDate: today,
      })
      created += 1
    }

    await archiveTaskGoalWithPeriod(goal.userId, goal.id, period.startDate, period.endDate)
    archived += 1
  }

  return { archived, created }
}

/** Fills all result buckets so the UI can always render 5 columns. */
export function resultCountsFor(day: Partial<Record<SheetResult, number>> | undefined): Record<SheetResult, number> {
  const filled: Record<SheetResult, number> = { done: 0, found: 0, hard_match: 0, soft_match: 0, not_found: 0, no_match: 0, other: 0 }
  if (!day) return filled
  for (const result of SHEET_RESULTS) {
    filled[result] = day[result] ?? 0
  }
  return filled
}

// Kept for the tasks service: validate + persist sheet members on save.
export { replaceTaskSheetMembers }
