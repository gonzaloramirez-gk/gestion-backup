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
 * - Los usuarios sin miembro mapeado se cuentan como "sin mapear" (no se
 *   pierden: aparecen en el resumen del sync).
 * - Los conteos se hacen UPSERT absoluto por (tarea, miembro, fecha,
 *   resultado): el histórico de fechas que dejan de estar en la hoja se
 *   conserva.
 */
import { parse } from "csv-parse/sync"
import { cache } from "react"

import type { SheetResult, TaskDayStat, TaskGapDetail, TaskGoal, TaskSheetMember, TaskSheetRow, Task, TaskWindow, UserRole } from "@/lib/domain"
import { SHEET_RESULTS } from "@/lib/domain/sheet"
import { isISODate, todayISO } from "@/lib/domain/date"
import { goalRangeForType } from "@/lib/domain/goal"
import { getTaskById, listAllTasksWithSheetUrl, setTaskLastSyncedAt, setTaskSyncError } from "@/lib/db/repos/tasks"
import { getMemberByPersonGlobal, listMembersGlobalWithPerson, type StoredMember } from "@/lib/db/repos/members"
import { mutate } from "@/lib/db/query"
import { normalizePersonName } from "@/lib/domain/person"
import {
  archiveTaskGoalWithPeriod,
  deleteTaskGoal as deleteTaskGoalRepo,
  getLatestStatDate,
  insertSheetRows,
  insertTaskGoal,
  listAllActiveDailyGoals,
  listAllSheetRows,
  listStatsAllTime,
  listStatsInRange,
  listTaskGoals,
  listTaskSheetMembers,
  listTaskDayFirstRows,
  replaceTaskSheetMembers,
  setTaskGoalStatus as setTaskGoalStatusRepo,
  updateTaskGoal as updateTaskGoalRepo,
  upsertDayStat,
  upsertTaskDayFirstRow,
  upsertTaskSheetMember,
} from "@/lib/db/repos/task-sheets"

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

async function fetchSheetCsv(url: string): Promise<string> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    headers: { "User-Agent": "Tracker-Interno/1.0" },
    cache: "no-store",
  })
  if (!response.ok) {
    throw new Error(`No se pudo descargar la planilla (HTTP ${response.status}).`)
  }
  return response.text()
}

/** dd/mm/aaaa → aaaa-mm-dd (fallback tolerante para planillas del cliente). */
function normalizeDate(value: string | undefined): string | null {
  const raw = (value ?? "").trim()
  if (!raw) return null
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10)
  const match = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (match) return `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`
  return null
}

/**
 * Lee una celda del CSV probando varios nombres de columna, case-insensitive.
 * Los formatos del cliente usan mayúsculas distintas (USER/USER_ID,
 * TASK_STATUS/STATUS, FECHA/TIM_DAY/SEARCH_DATE, DETAIL) y nunca cambian.
 */
function cell(row: Record<string, string | undefined>, ...names: string[]): string {
  const lowerToValue = new Map<string, string | undefined>()
  for (const key of Object.keys(row)) {
    lowerToValue.set(key.toLowerCase(), row[key])
  }
  for (const name of names) {
    const value = lowerToValue.get(name.toLowerCase())
    if (value !== undefined && value.trim() !== "") return value.trim()
  }
  return ""
}

function classifyResult(value: string | undefined): SheetResult | "omitted" {
  const raw = (value ?? "").trim().toLowerCase()
  if (!raw) return "other"
  // "Omitted_Hard_Match": duplicado del mismo GLOBAL_USER_PRODUCT_ID en otro
  // site, saltado por la plataforma porque el primero ya dio hard match.
  // No es un hard match real: esa fila no se registra en el dashboard.
  if (raw.includes("omitted")) return "omitted"
  // "No_Match" (tag_dataset) es un resultado propio: la plataforma NO encontró
  // el producto. Se distingue de "not_found" (el operador no aparece en la
  // planilla de miembros). Va ANTES del check de hard/soft.
  if (raw.includes("no_match") || raw.includes("no match")) return "no_match"
  if (raw.includes("not_found") || raw.includes("notfound")) return "not_found"
  if (raw.includes("hard")) return "hard_match"
  if (raw.includes("soft")) return "soft_match"
  return "other"
}

/**
 * ms de un timestamp de planilla. Acepta ISO 8601 / "YYYY-MM-DD HH:MM:SS"
 * (via new Date) y el formato del cliente "dd/mm/yyyy HH:MM:SS" (naive,
 * construido en UTC para que la resta sea independiente del TZ del server).
 */
function parseTimestampMs(value: string): number {
  const trimmed = value.trim()
  const eu = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{2}):(\d{2}):(\d{2})$/)
  if (eu) {
    const [, d, m, y, h, min, s] = eu.map(Number)
    return Date.UTC(y, m - 1, d, h, min, s)
  }
  return new Date(trimmed.replace(" ", "T")).getTime()
}

/**
 * Parse a timestamp string from the sheet (ISO 8601, "YYYY-MM-DD HH:MM:SS"
 * or the client's "dd/mm/yyyy HH:MM:SS"). Returns elapsed seconds or null
 * when unparseable / non-positive.
 */
function parseElapsed(startStr: string | undefined, endStr: string | undefined): number | null {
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
 * Normaliza un timestamp de la planilla a "YYYY-MM-DD HH:MM:SS". La planilla
 * ya entrega la hora local correcta (el desfase UTC-4 se resolvió del lado
 * de la hoja). Acepta ISO 8601, "YYYY-MM-DD HH:MM:SS" y el formato del
 * cliente "dd/mm/yyyy HH:MM:SS". Si el parseo falla, devuelve el original
 * sin tocar.
 */
function normalizeTimestamp(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  // dd/mm/yyyy HH:MM:SS (tag_dataset) → YYYY-MM-DD HH:MM:SS
  const eu = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/)
  if (eu) {
    const [, d, m, y, h, min, s] = eu
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")} ${h}:${min}:${s}`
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

/** "YYYY-MM-DD HH:MM:SS" → segundos dentro del día (naive, sin TZ). */
function secondsOfDay(timestamp: string): number {
  const match = timestamp.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/)
  if (!match) return NaN
  return Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4])
}

/**
 * Gap efectivo entre dos timestamps del MISMO día: al gap bruto se le resta
 * la porción que cae dentro de la ventana de almuerzo con gracia. Devuelve 0
 * cuando el gap cae entero en el almuerzo (ej: tarea 12:55 → 14:01).
 */
function effectiveGapSeconds(fromISO: string, toISO: string): number {
  const fromSec = secondsOfDay(fromISO)
  const toSec = secondsOfDay(toISO)
  if (Number.isNaN(fromSec) || Number.isNaN(toSec)) return NaN
  const rawGap = toSec - fromSec
  if (rawGap <= 0) return 0
  const lunchOverlap = Math.max(0, Math.min(toSec, LUNCH_GRACE_END_SEC) - Math.max(fromSec, LUNCH_GRACE_START_SEC))
  return Math.max(0, rawGap - lunchOverlap)
}

/**
 * Gap real entre dos filas consecutivas del MISMO día.
 *
 * Caso secuencial (M6): curr.start > prev.finish → gap = curr.start − prev.finish.
 * Caso lote (tag_dataset): la web app asigna bloques de 10 tareas con el
 * MISMO Timestamp_Init, así que curr.start <= prev.finish y el tiempo libre
 * real es la diferencia entre los Timestamp_Finish consecutivos (el
 * operador completó prev en prev.finish y completó curr en curr.finish).
 * Devuelve NaN cuando no se puede calcular; 0 cuando no hay tiempo libre.
 */
function gapBetweenRows(prevEnd: string, currStart: string, currEnd: string): number {
  const fromSec = secondsOfDay(prevEnd)
  const startSec = secondsOfDay(currStart)
  const endSec = secondsOfDay(currEnd)
  if (Number.isNaN(fromSec) || Number.isNaN(startSec) || Number.isNaN(endSec)) return NaN

  if (startSec > fromSec) {
    // Secuencial: el tiempo libre es del fin de la anterior al inicio de la actual.
    return effectiveGapSeconds(prevEnd, currStart)
  }
  // Mismo lote: el tiempo libre es entre los finishes (si la actual terminó después).
  if (endSec <= fromSec) return 0
  return effectiveGapSeconds(prevEnd, currEnd)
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
  byResult: Record<SheetResult, number>
  byMember: Record<string, { done: number; hardMatch: number; softMatch: number; notFound: number; noMatch: number; other: number }>
  /**
   * Links auto-created by this run (normalized sheet_user → member in the
   * creator's celula). Persisted in task_sheet_members, visible/editable.
   */
  autoMatchedLinks: number
  /** Advertencia no fatal (ej. la planilla no tenía filas contables). */
  warning?: string
}

const emptyResultCounts = (): Record<SheetResult, number> => ({
  done: 0,
  hard_match: 0,
  soft_match: 0,
  not_found: 0,
  no_match: 0,
  other: 0,
})

function emptyMemberCounts() {
  return { done: 0, hardMatch: 0, softMatch: 0, notFound: 0, noMatch: 0, other: 0 }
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

/**
 * Pipeline completo de sync de una tarea con planilla vinculada: descarga →
 * parseo → traducción (alias manual gana; auto-match por persona/célula) →
 * agregado → upsert. Lo llaman el cron (todas las tareas), el alta/edición
 * de una tarea con URL de planilla y el botón "Sincronizar ahora". Si
 * falla, el mensaje se persiste en la tarea (`last_sync_error`) para que la
 * UI lo muestre; un sync exitoso lo limpia.
 * Un sync sin filas contadas no es un fallo: se devuelve en `warning`.
 */
export async function syncTaskSheet(taskId: string): Promise<TaskSyncSummary> {
  try {
    const task = await getTaskById(taskId)
    if (!task) throw new Error("Tarea no encontrada.")
    if (!task.sheetUrl) throw new Error("La tarea no tiene una hoja vinculada.")
    const exportUrl = toCsvExportUrl(task.sheetUrl)
    if (!exportUrl) throw new Error("La URL no es una planilla de Google Sheets válida.")

    const members = await listTaskSheetMembers(taskId)
    const aliasToMember = new Map(members.map((m) => [m.sheetUser.trim().toLowerCase(), m.memberId]))

    const csv = await fetchSheetCsv(exportUrl)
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

    const counts = new Map<string, number>()
    const elapsedByKey = new Map<string, ElapsedAccum>()
    const keyOf = (memberId: string, date: string, result: SheetResult) => `${memberId}|${date}|${result}`
    const dateKeyOf = (memberId: string, date: string) => `${memberId}|${date}`

    // (memberId, date) keys present in the sheet run — counted or omitted.
    // Used to zero out stale buckets on dates the sheet still covers.
    const memberDateKeys = new Set<string>()

    // Individual rows to persist (for gap calculation and detail views).
    type SheetRowInput = {
      memberId: string
      date: string
      result: SheetResult
      timestampStart: string | null
      timestampEnd: string | null
      elapsedSeconds: number | null
      sortOrder: number
      /** Decisiones de la planilla 1688 (soft_match / no_match). */
      detailJson: string | null
      offeringAttValorDecision: string | null
      rivalAttValorDecision: string | null
    }
    const sheetRowsToInsert: SheetRowInput[] = []

    let sortOrder = 0
    for (const row of rows) {
      sortOrder += 1
      const user = cell(row, "USER", "USER_ID")
      if (!user) continue
      // Alias manual (trim + lowercase) siempre gana; si no hay, auto-match
      // por persona global (todas las células). El link auto-creado se
      // persiste (visible/editable en la UI) y se cachea para esta corrida.
      let memberId = aliasToMember.get(user.toLowerCase())
      if (!memberId) {
        const auto = await autoMatchSheetUser(user)
        if (auto) {
          memberId = auto.id
          aliasToMember.set(user.toLowerCase(), memberId)
          await upsertTaskSheetMember(taskId, memberId, user)
          summary.autoMatchedLinks += 1
        }
      }
      if (!memberId) {
        summary.unmatchedUsers[user] = (summary.unmatchedUsers[user] ?? 0) + 1
        continue
      }
      const status = cell(row, "TASK_STATUS", "STATUS").toLowerCase()
      // M6 usa "done"; 1688 (tageo de productos) usa "Completed".
      if (status !== "done" && status !== "completed") continue
      const date =
        normalizeDate(cell(row, "FECHA", "TIM_DAY", "SEARCH_DATE", "DATE"))
      if (!date || !isISODate(date)) continue
      // Solo la fecha del día del sync: las planillas acumuladas (tag_dataset)
      // pueden traer filas de días anteriores — se ignoran, nunca histórico.
      if (date !== todayISO()) continue

      const memberDateKey = dateKeyOf(memberId, date)
      memberDateKeys.add(memberDateKey)

      const result = classifyResult(cell(row, "FINAL_RESULT", "DECISION"))
      // Omitted rows are duplicates the platform skipped: they don't register
      // in the dashboard at all (no hard match, no done, no detail row).
      if (result === "omitted") continue
      summary.countedRows += 1
      summary.byResult[result] += 1
      let memberCounts = summary.byMember[memberId]
      if (!memberCounts) {
        memberCounts = emptyMemberCounts()
        summary.byMember[memberId] = memberCounts
      }
      if (result === "hard_match") memberCounts.hardMatch += 1
      else if (result === "soft_match") memberCounts.softMatch += 1
      else if (result === "not_found") memberCounts.notFound += 1
      else if (result === "no_match") memberCounts.noMatch += 1
      else memberCounts.other += 1
      memberCounts.done += 1

      const key = keyOf(memberId, date, result)
      counts.set(key, (counts.get(key) ?? 0) + 1)

      // Elapsed time from the timestamp columns (TIMESTAMP_START/END, or
      // tag_dataset's Timestamp_Init/Timestamp_Finish).
      // The sheet already provides Argentina local time — no offset needed.
      const rawTimestampStart = cell(row, "TIMESTAMP_START", "TIMESTAMP_INIT")
      const rawTimestampEnd = cell(row, "TIMESTAMP_END", "TIMESTAMP_FINISH")
      const timestampStart = normalizeTimestamp(rawTimestampStart)
      const timestampEnd = normalizeTimestamp(rawTimestampEnd)
      // Elapsed is a difference — unaffected by the offset.
      const elapsed = parseElapsed(rawTimestampStart, rawTimestampEnd)
      if (elapsed !== null) {
        accumulateElapsed(elapsedByKey, key, elapsed)
        // Also accumulate on the aggregate "done" key for this (memberId, date).
        accumulateElapsed(elapsedByKey, keyOf(memberId, date, "done"), elapsed)
      }

      // Collect individual row for gap calculation and detail accordion.
      sheetRowsToInsert.push({
        memberId,
        date,
        result,
        timestampStart: timestampStart,
        timestampEnd: timestampEnd,
        elapsedSeconds: elapsed,
        sortOrder,
        detailJson: cell(row, "DETAIL") || null,
        offeringAttValorDecision: cell(row, "OFFERING_ATT_VALOR_DECISION") || null,
        rivalAttValorDecision: cell(row, "RIVAL_ATT_VALOR_DECISION") || null,
      })
    }

    // Un sync que no cuenta nada es casi siempre un problema de configuración:
    // se avisa en la UI (warning) sin marcar la tarea como fallida.
    if (summary.countedRows === 0) {
      summary.warning =
        summary.totalRows === 0
          ? "La planilla no devolvió filas: comprueba que sea pública y tenga datos."
          : "La planilla no tiene filas contadas: comprueba que los miembros estén mapeados y que las filas tengan estado 'done'/'Completed'."
    }

    // Persist individual rows (for gap calculation and detail accordion).
    await insertSheetRows(taskId, sheetRowsToInsert)

    // Calculate gaps: group rows by (memberId, date), sort by timestamp_start,
    // compute gaps between consecutive rows.
    type GapAccum = {
      totalGapSeconds: number
      maxGapSeconds: number
      gapCount: number
      coverageStart: string
      coverageEnd: string
    }
    const gapByKey = new Map<string, GapAccum>()

    if (sheetRowsToInsert.length > 0) {
      // Group by (memberId, date).
      const rowsByMemberDate = new Map<string, SheetRowInput[]>()
      for (const row of sheetRowsToInsert) {
        const k = `${row.memberId}|${row.date}`
        let arr = rowsByMemberDate.get(k)
        if (!arr) {
          arr = []
          rowsByMemberDate.set(k, arr)
        }
        arr.push(row)
      }

      // Persistent first-row-of-day cache: even if the client deletes the
      // day's first not_found row from the sheet, its start time survives.
      const batchDates = [...new Set(sheetRowsToInsert.map((r) => r.date))]
      const persistedFirst = await listTaskDayFirstRows(taskId, batchDates)
      const persistedByKey = new Map(persistedFirst.map((p) => [`${p.memberId}|${p.date}`, p]))

      for (const [k, groupRows] of rowsByMemberDate) {
        // Only rows with valid timestamp_start can be used for gap calculation.
        const timed = groupRows.filter((r) => r.timestampStart && r.timestampEnd)
        if (timed.length === 0) continue

        // Sort by timestamp_start.
        timed.sort((a, b) => (a.timestampStart! < b.timestampStart! ? -1 : a.timestampStart! > b.timestampStart! ? 1 : 0))

        // Persist the day's first timed row (earliest wins — never moves later).
        const first = timed[0]
        await upsertTaskDayFirstRow(taskId, first.memberId, first.date, {
          timestampStart: first.timestampStart!,
          timestampEnd: first.timestampEnd!,
          elapsedSeconds: first.elapsedSeconds,
          result: first.result,
        })

        // Coverage start: use the persisted (earliest ever seen) start; the
        // batch's first row may be later if the original was deleted.
        const persisted = persistedByKey.get(k)
        const coverageStart = persisted && persisted.timestampStart < first.timestampStart!
          ? persisted.timestampStart
          : first.timestampStart!

        if (timed.length < 2) {
          // Una sola fila: guardar cobertura igual (start=end de esa fila),
          // sin gaps — la línea de tiempo la necesita aunque no haya baches.
          gapByKey.set(k, { totalGapSeconds: 0, maxGapSeconds: 0, gapCount: 0, coverageStart, coverageEnd: timed[0].timestampEnd! })
          continue
        }

        let totalGap = 0
        let maxGap = 0
        let gapCount = 0
        let coverageEnd = timed[0].timestampEnd!

        for (let i = 1; i < timed.length; i++) {
          const prev = timed[i - 1]
          const curr = timed[i]
          // Gap real entre filas: secuencial (M6) o por finishes cuando el
          // lote comparte start (tag_dataset). Excluye almuerzo y gaps bajo
          // el umbral de la tarea.
          const gapSec = gapBetweenRows(prev.timestampEnd!, curr.timestampStart!, curr.timestampEnd!)
          if (Number.isNaN(gapSec) || gapSec < task.gapThresholdSeconds) continue
          totalGap += gapSec
          if (gapSec > maxGap) maxGap = gapSec
          gapCount += 1
          // Update coverage.
          if (curr.timestampEnd! > coverageEnd) coverageEnd = curr.timestampEnd!
        }

        // Siempre persistir (aunque gapCount sea 0): la cobertura alimenta la
        // línea de tiempo; los stats de gap en 0 son un estado válido.
        gapByKey.set(k, { totalGapSeconds: totalGap, maxGapSeconds: maxGap, gapCount, coverageStart, coverageEnd })
      }
    }

    // Aggregate (memberId, date) totals for the "done" virtual stat.
    const dateTotals = new Map<string, number>()
    for (const [key, count] of counts) {
      const [memberId, date] = key.split("|")
      const dateKey = `${memberId}|${date}`
      dateTotals.set(dateKey, (dateTotals.get(dateKey) ?? 0) + count)
    }

    // Upsert per-result stats with elapsed time.
    //
    // Los conteos son ABSOLUTOS por corrida: cada sync sobreescribe el valor
    // anterior para (tarea, miembro, fecha, resultado) sin comparar. Si el
    // cliente borra filas de la hoja (ej: pepito bajó de 100 a 40 not_found
    // porque se repasan), los conteos simplemente bajan — nunca es un error.
    // El único aviso no fatal es countedRows === 0 (ninguna fila contada).
    for (const [key, count] of counts) {
      const [memberId, date, result] = key.split("|")
      await upsertDayStat(taskId, memberId, date, result as SheetResult, count, timeStats(elapsedByKey.get(key)))
    }

    // Upsert aggregate "done" rows (so UI tabs and goals see real totals).
    for (const [dateKey, total] of dateTotals) {
      const [memberId, date] = dateKey.split("|")
      const doneKey = keyOf(memberId, date, "done")
      const gapKey = `${memberId}|${date}`
      const gap = gapByKey.get(gapKey)
      await upsertDayStat(
        taskId,
        memberId,
        date,
        "done",
        total,
        timeStats(elapsedByKey.get(doneKey)),
        gap
          ? { totalGapSeconds: gap.totalGapSeconds, maxGapSeconds: gap.maxGapSeconds, gapCount: gap.gapCount, coverageStart: gap.coverageStart, coverageEnd: gap.coverageEnd }
          : undefined,
      )
    }

    // Zero out buckets that disappeared for dates present in this run (e.g.
    // Omitted_Hard_Match rows previously persisted as hard_match): the counts
    // are absolute per date, so a bucket absent from the sheet now is 0. It
    // also covers dates whose rows are ALL omitted — no counted row, so every
    // bucket from a previous sync must go. The "done" virtual bucket is always
    // upserted for dates with counted rows, so it counts as present only there.
    const presentResults = new Map<string, Set<string>>()
    for (const dateKey of memberDateKeys) {
      presentResults.set(dateKey, new Set())
    }
    for (const [key] of counts) {
      const [memberId, date, result] = key.split("|")
      const dateKey = dateKeyOf(memberId, date)
      let set = presentResults.get(dateKey)
      if (!set) {
        set = new Set()
        presentResults.set(dateKey, set)
      }
      set.add(result)
    }
    for (const [dateKey] of dateTotals) {
      presentResults.get(dateKey)?.add("done")
    }
    for (const [dateKey, results] of presentResults) {
      const [memberId, date] = dateKey.split("|")
      if (results.size === 0) {
        // No counted rows for this date (all omitted): drop every bucket.
        await mutate(
          "DELETE FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ?",
          [taskId, memberId, date],
        )
        continue
      }
      const placeholders = [...results].map(() => "?").join(",")
      await mutate(
        `DELETE FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result NOT IN (${placeholders})`,
        [taskId, memberId, date, ...results],
      )
    }
    await setTaskLastSyncedAt(taskId, new Date().toISOString())

    return summary
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try {
      await setTaskSyncError(taskId, message)
    } catch {
      // Persistir el fallo no debe tapar el error original.
    }
    throw error
  }
}

/** Cron path: sync de todas las tareas con planilla, recolectando resultados. */
export async function syncAllTaskSheets(): Promise<Array<{ taskId: string; ok: boolean; error?: string }>> {
  const tasks = await listAllTasksWithSheetUrl()
  const results: Array<{ taskId: string; ok: boolean; error?: string }> = []
  for (const task of tasks) {
    try {
      await syncTaskSheet(task.id)
      results.push({ taskId: task.id, ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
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
  members: Array<TaskSheetMember & { memberName: string; celula: string | null }>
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
   * Ventanas de trabajo (task blocks) por (memberId, date), ordenadas por
   * timestampStart. Se usan para reconstruir la timeline completa
   * (trabajo + gaps) en la UI.
   */
  taskWindows: Map<string, Map<string, TaskWindow[]>>
  /**
   * Células presentes en el roster COMPLETO de la tarea (sin filtro de rol).
   * El supervisor la usa para elegir qué célula mirar — default: la suya.
   */
  celulas: string[]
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
 * Mismo algoritmo de gaps que el sync: filas con timestamp_start && timestamp_end,
 * ordenadas por timestamp_start, gap = curr.start − prev.end (ms > 0). Cada gap
 * queda como ventana [fin de la anterior, inicio de la siguiente]. Se recorta a 5
 * por (miembro, día): la UI decide cuántos mostrar y el payload se mantiene liviano.
 */
function buildGapDetails(rows: TaskSheetRow[], thresholdSeconds: number): Map<string, Map<string, TaskGapDetail[]>> {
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

  const details = new Map<string, Map<string, TaskGapDetail[]>>()
  for (const [key, group] of byMemberDate) {
    if (group.length < 2) continue
    group.sort((a, b) => (a.timestampStart! < b.timestampStart! ? -1 : a.timestampStart! > b.timestampStart! ? 1 : 0))
    const gaps: TaskGapDetail[] = []
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1]
      const curr = group[i]
      // Same lunch-aware + task-threshold gap as the sync: lunch
      // (13:00–14:00 + 5min grace) and gaps under the task's threshold
      // never reach the UI.
      const seconds = gapBetweenRows(prev.timestampEnd!, curr.timestampStart!, curr.timestampEnd!)
      if (Number.isNaN(seconds) || seconds < thresholdSeconds) continue
      gaps.push({
        from: prev.timestampEnd!,
        // El fin de la ventana: en el caso lote (mismo start) el gap real va
        // del finish anterior al finish actual — con curr.start la ventana
        // sería negativa y la barra no lo pintaría.
        to: secondsOfDay(curr.timestampStart!) > secondsOfDay(prev.timestampEnd!)
          ? curr.timestampStart!
          : curr.timestampEnd!,
        seconds,
      })
    }
    if (gaps.length === 0) continue
    gaps.sort((a, b) => b.seconds - a.seconds)
    const [memberId, date] = key.split("|")
    let byDate = details.get(memberId)
    if (!byDate) {
      byDate = new Map()
      details.set(memberId, byDate)
    }
    byDate.set(date, gaps.slice(0, 5))
  }
  return details
}

/**
 * Agrupa las ventanas de trabajo (task blocks con timestamp) por (memberId, date),
 * ordenadas por timestampStart. Se usa en la UI para construir la timeline completa.
 */
function buildTaskWindows(rows: TaskSheetRow[]): Map<string, Map<string, TaskWindow[]>> {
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
    group.sort((a, b) => (a.timestampStart! < b.timestampStart! ? -1 : a.timestampStart! > b.timestampStart! ? 1 : 0))
    const windows: TaskWindow[] = group.map((r) => ({ start: r.timestampStart!, end: r.timestampEnd! }))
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

export async function getTaskSheetView(
  viewer: SheetViewer,
  taskId: string,
  celula?: string | null,
  options?: { unscoped?: boolean },
): Promise<TaskSheetView> {
  const task = await getTaskById(taskId)
  if (!task) throw new Error("Tarea no encontrada.")
  if (!task.sheetUrl) throw new Error("La tarea no tiene hoja vinculada.")
  const [links, globalMembers] = await Promise.all([listTaskSheetMembers(taskId), listMembersGlobalWithPerson()])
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
    if (!options?.unscoped && viewer.role === "supervisor" && !celula && member.userId !== viewer.id) continue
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
  }))

  // Todas las células del roster (sin el filtro del viewer) — el selector
  // de la UI las ofrece todas; el supervisor por default mira la suya.
  const celulas = [...new Set(links.map((link) => byId.get(link.memberId)?.celula).filter((c): c is string => Boolean(c)))].sort(
    (a, b) => a.localeCompare(b, "es"),
  )

  const [stats, allRows] = await Promise.all([
    listStatsAllTime(taskId, viewMembers.map((member) => member.memberId)),
    listAllSheetRows(taskId),
  ])
  const rowsForDetail = allRows.filter((row) => visibleIds.has(row.memberId))

  // Build elapsed map: only "done" rows with time data.
  const elapsed = new Map<string, Map<string, DayElapsed>>()
  // Build gaps map: only "done" rows with gapCount > 0.
  const gaps = new Map<string, Map<string, TaskDayStat>>()
  for (const stat of stats) {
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

  return {
    task,
    members: viewMembers,
    stats: statsToMatrix(stats),
    elapsed,
    gaps,
    gapDetails: buildGapDetails(rowsForDetail, task.gapThresholdSeconds),
    taskWindows: buildTaskWindows(rowsForDetail),
    celulas,
  }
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
  const task = await getTaskById(goal.taskId)
  const links = await listTaskSheetMembers(goal.taskId)
  const globalMembers = await listMembersGlobalWithPerson()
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
 * el primer sync de las 9am). Idempotente: una segunda corrida el mismo día
 * no encuentra diarios activos vencidos → no-op.
 */
export async function rolloverDailyGoals(): Promise<{ archived: number; created: number }> {
  const goals = await listAllActiveDailyGoals()
  const today = todayISO()
  let archived = 0
  let created = 0

  for (const goal of goals) {
    // Mismo cálculo de período que getTaskGoalView (ancla dinámica).
    const links = await listTaskSheetMembers(goal.taskId)
    const memberIds =
      goal.memberIds.length > 0 ? goal.memberIds : links.map((link) => link.memberId)
    const latestStat = await getLatestStatDate(goal.taskId, memberIds)
    const period = goalRangeForType(goal.type, latestStat ?? today)

    // El período aún no venció (hoy o futuro): no se toca.
    if (period.endDate >= today) continue

    await archiveTaskGoalWithPeriod(goal.userId, goal.id, period.startDate, period.endDate)
    archived += 1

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

  return { archived, created }
}

/** Fills all result buckets so the UI can always render 5 columns. */
export function resultCountsFor(day: Partial<Record<SheetResult, number>> | undefined): Record<SheetResult, number> {
  const filled: Record<SheetResult, number> = { done: 0, hard_match: 0, soft_match: 0, not_found: 0, no_match: 0, other: 0 }
  if (!day) return filled
  for (const result of SHEET_RESULTS) {
    filled[result] = day[result] ?? 0
  }
  return filled
}

// Kept for the tasks service: validate + persist sheet members on save.
export { replaceTaskSheetMembers }
