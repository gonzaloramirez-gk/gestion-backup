/**
 * Ingesta push de planillas (POST /api/ingest/sheets) — la usa el proyecto
 * Apps Script para empujar filas trabajadas sin esperar el pull CSV.
 *
 * Pipeline (cambiado el 2026-10-01 tras el incidente de M6):
 * - Inserción idempotente vía `insertSheetRows` (dedupe por contenido +
 *   resolución de colisiones de slot, que antes se perdían en silencio).
 * - El push YA NO recalcula. Sólo ENCOLA las fechas tocadas en
 *   `task_recompute_queue` (092); un drain del worker corre UN
 *   `recomputeTaskSheetDates` por tarea con la unión de las fechas
 *   pendientes (mismos umbrales/ventanas que el sync, sin cambios).
 *
 * POR QUÉ se separó: el lock por planilla de `ingest_jobs` (079) deja un solo
 * job `running` en toda la flota, así que recalcular dentro del push ataba el
 * throughput de M6 a la duración de UN recompute (~1 cada 16 s medidos: 1.800
 * jobs en 9 h). Un solo job lento congelaba la planilla entera. Insertar es de
 * milisegundos; recalcular, no — y ahora corre coalescido por tarea (~10–20
 * recomputes/día en vez de ~1.800).
 *
 * El mapeo fila push → columnas de `task_sheet_rows` vive en
 * docs/sheets-ingest.md (tabla/columna, sin reinventar columnas).
 */
import { timingSafeEqual } from "node:crypto"

import type { Task } from "@/lib/domain"
import { isISODate } from "@/lib/domain/date"
import { normalizePersonName } from "@/lib/domain/person"
import { getMemberByPersonGlobal } from "@/lib/db/repos/members-switch"
import { enqueueRecomputeDates } from "@/lib/db/repos/task-recompute-queue-switch"
import { getTaskById, listTasks, setTaskLastSyncedAt } from "@/lib/db/repos/tasks-switch"
import {
  insertSheetRows,
  listTaskSheetMembers,
  touchTaskSheetDerivedComputedAt,
  upsertTaskSheetMember,
} from "@/lib/db/repos/task-sheets-switch"
import {
  SYNC_FROM_DATE,
  classifyResult,
  invalidateTaskSheetDerivedCache,
  isPerSiteCounting,
  normalizeTimestamp,
  parseElapsed,
  secondsOfDay,
} from "@/lib/services/task-sheets"

/** Cap de lote: más filas → 413 con contrato de paginado (ver docs). */
export const SHEETS_INGEST_MAX_ROWS = 2000

/** Timestamp de planilla: "YYYY-MM-DD HH:MM:SS" (formato interno actual). */
const PUSH_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/

export type SheetsIngestRow = {
  mail: string
  inicio: string
  fin: string
  iniciativa?: string
  intento?: string | number
  /**
   * Número de fila REAL en el espejo (1-based, encabezado incluido). Es
   * ADITIVO: sin él el comportamiento es el de siempre (`desdeFila + index`).
   *
   * POR QUÉ existe: `sort_order` es el slot físico de la fila (UNIQUE de
   * `task_sheet_rows`), y el push derivaba el slot del OFFSET de página. Eso
   * obligaba al Apps Script a mandar páginas CONTIGUAS del espejo: con las
   * filas trabajadas dispersas entre 10k, 3.239 filas salían en ~1.098 páginas
   * (muchas de 1 fila) y cada página era 1 job. Mandando el número de fila
   * real, el origen puede agrupar filas no contiguas en una sola página.
   */
  fila?: number
  extras?: Record<string, string | number | boolean | null>
}

export type SheetsIngestBody = {
  planilla: string
  desdeFila?: number
  hastaFila?: number
  filas: SheetsIngestRow[]
}

export type SheetsIngestErrorCode =
  | "BAD_SHAPE"
  | "TOO_LARGE"
  | "NOT_FOUND"
  | "AMBIGUOUS"
  | "ARCHIVED"
  | "UNMATCHED" // Legado: ya no se lanza (los no mapeados van en `omitidas` con 200).
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "CONFIG"
  | "INTERNAL"

export class SheetsIngestError extends Error {
  readonly code: SheetsIngestErrorCode
  constructor(code: SheetsIngestErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** Compara el secreto en tiempo constante; nunca loguea ninguno de los dos. */
export function ingestSecretsEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.length !== b.length) {
    // Comparación dummy del mismo costo para no filtrar la longitud por timing.
    const dummy = Buffer.alloc(Math.max(a.length, b.length))
    try {
      timingSafeEqual(dummy, dummy)
    } catch {
      // No-op: el dummy siempre compara consigo mismo.
    }
    return false
  }
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

/** Valida el secreto del header; lanza 401/403/500 con mensajes seguros. */
export function assertIngestSecret(provided: string | null): void {
  const expected = process.env.SHEETS_INGEST_SECRET
  if (!expected) {
    throw new SheetsIngestError("CONFIG", "Ingesta no configurada.")
  }
  if (!provided) {
    throw new SheetsIngestError("UNAUTHORIZED", "Falta el secreto de ingesta.")
  }
  if (!ingestSecretsEqual(provided, expected)) {
    throw new SheetsIngestError("FORBIDDEN", "Secreto de ingesta inválido.")
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function badShape(message: string): SheetsIngestError {
  return new SheetsIngestError("BAD_SHAPE", message)
}

/**
 * Validación estricta del body. Todo lo que no cumpla el contrato → 400 con
 * mensaje seguro (sin secreto, sin volcar el body).
 */
export function validateIngestBody(json: unknown): SheetsIngestBody {
  if (!isPlainObject(json)) throw badShape("Cuerpo inválido: se esperaba un objeto JSON.")
  const { planilla, desdeFila, hastaFila, filas } = json

  if (typeof planilla !== "string" || planilla.trim().length === 0 || planilla.trim().length > 200) {
    throw badShape("Cuerpo inválido: planilla debe ser el título o id de la tarea (1–200 caracteres).")
  }
  if (desdeFila !== undefined && (!Number.isInteger(desdeFila) || (desdeFila as number) < 1)) {
    throw badShape("Cuerpo inválido: desdeFila debe ser un entero >= 1.")
  }
  if (hastaFila !== undefined && (!Number.isInteger(hastaFila) || (hastaFila as number) < 1)) {
    throw badShape("Cuerpo inválido: hastaFila debe ser un entero >= 1.")
  }
  if (
    desdeFila !== undefined &&
    hastaFila !== undefined &&
    (hastaFila as number) < (desdeFila as number)
  ) {
    throw badShape("Cuerpo inválido: hastaFila debe ser >= desdeFila.")
  }
  if (!Array.isArray(filas)) throw badShape("Cuerpo inválido: filas debe ser un array.")
  if (filas.length > SHEETS_INGEST_MAX_ROWS) {
    throw new SheetsIngestError(
      "TOO_LARGE",
      `Lote demasiado grande: máximo ${SHEETS_INGEST_MAX_ROWS} filas por request (pagina el envío).`,
    )
  }
  // Las páginas con `fila` explícita pueden ser NO contiguas a propósito (el
  // origen agrupa filas dispersas del espejo para colapsar el número de
  // requests), así que `filas.length` no tiene por qué calzar con el rango
  // desdeFila–hastaFila. La validación de contigüidad se mantiene íntegra para
  // el contrato legacy (sin `fila`), que sigue siendo el que deriva el slot
  // por offset de página.
  const hasExplicitRowNumbers = filas.some((fila) => isPlainObject(fila) && fila.fila !== undefined)
  if (
    !hasExplicitRowNumbers &&
    desdeFila !== undefined &&
    hastaFila !== undefined &&
    filas.length !== (hastaFila as number) - (desdeFila as number) + 1
  ) {
    throw badShape("Cuerpo inválido: filas.length no coincide con el rango desdeFila–hastaFila.")
  }

  const out: SheetsIngestRow[] = filas.map((fila, index) => validateIngestRow(fila, index))
  return {
    planilla: (planilla as string).trim(),
    ...(desdeFila !== undefined ? { desdeFila: desdeFila as number } : {}),
    ...(hastaFila !== undefined ? { hastaFila: hastaFila as number } : {}),
    filas: out,
  }
}

function validateIngestRow(fila: unknown, index: number): SheetsIngestRow {
  const where = `fila ${index}`
  if (!isPlainObject(fila)) throw badShape(`Cuerpo inválido: ${where} debe ser un objeto.`)
  const { mail, inicio, fin, iniciativa, intento, fila: filaNumero, extras } =
    fila as Record<string, unknown>

  if (typeof mail !== "string" || mail.trim().length === 0 || mail.trim().length > 320) {
    throw badShape(`Cuerpo inválido: ${where}.mail debe ser un string no vacío (máx. 320).`)
  }
  assertPushTimestamp(inicio, `${where}.inicio`)
  assertPushTimestamp(fin, `${where}.fin`)
  if ((inicio as string).slice(0, 10) !== (fin as string).slice(0, 10)) {
    throw badShape(`Cuerpo inválido: ${where} debe empezar y terminar el mismo día.`)
  }
  if (typeof iniciativa !== "undefined" && (typeof iniciativa !== "string" || iniciativa.length > 500)) {
    throw badShape(`Cuerpo inválido: ${where}.iniciativa debe ser un string (máx. 500).`)
  }
  if (
    typeof intento !== "undefined" &&
    typeof intento !== "string" &&
    typeof intento !== "number"
  ) {
    throw badShape(`Cuerpo inválido: ${where}.intento debe ser string o número.`)
  }
  if (typeof intento === "string" && intento.length > 100) {
    throw badShape(`Cuerpo inválido: ${where}.intento demasiado largo (máx. 100).`)
  }
  if (filaNumero !== undefined && (!Number.isInteger(filaNumero) || (filaNumero as number) < 1)) {
    throw badShape(
      `Cuerpo inválido: ${where}.fila debe ser un entero >= 1 (número de fila del espejo).`,
    )
  }

  let cleanExtras: Record<string, string | number | boolean | null> | undefined
  if (typeof extras !== "undefined") {
    if (!isPlainObject(extras)) throw badShape(`Cuerpo inválido: ${where}.extras debe ser un objeto plano.`)
    const keys = Object.keys(extras)
    if (keys.length > 20) throw badShape(`Cuerpo inválido: ${where}.extras admite hasta 20 claves.`)
    cleanExtras = {}
    for (const key of keys) {
      if (key.length === 0 || key.length > 100) {
        throw badShape(`Cuerpo inválido: ${where}.extras tiene una clave inválida.`)
      }
      const value = (extras as Record<string, unknown>)[key]
      if (
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean" &&
        value !== null
      ) {
        throw badShape(`Cuerpo inválido: ${where}.extras solo admite string/número/booleano/null.`)
      }
      if (typeof value === "string" && value.length > 2000) {
        throw badShape(`Cuerpo inválido: ${where}.extras tiene un valor demasiado largo.`)
      }
      cleanExtras[key] = value as string | number | boolean | null
    }
  }

  return {
    mail: (mail as string).trim(),
    inicio: (inicio as string).trim(),
    fin: (fin as string).trim(),
    ...(typeof iniciativa === "string" ? { iniciativa } : {}),
    ...(typeof intento !== "undefined" ? { intento: intento as string | number } : {}),
    ...(typeof filaNumero === "number" ? { fila: filaNumero } : {}),
    ...(cleanExtras ? { extras: cleanExtras } : {}),
  }
}

function assertPushTimestamp(value: unknown, where: string): void {
  if (typeof value !== "string") throw badShape(`Cuerpo inválido: ${where} debe ser "YYYY-MM-DD HH:MM:SS".`)
  const trimmed = value.trim()
  const match = trimmed.match(PUSH_TIMESTAMP_PATTERN)
  if (!match) throw badShape(`Cuerpo inválido: ${where} debe ser "YYYY-MM-DD HH:MM:SS".`)
  // Fecha calendario real (2026-02-30 → 400) + hora dentro de rango.
  if (!isISODate(trimmed.slice(0, 10))) {
    throw badShape(`Cuerpo inválido: ${where} no es una fecha/hora válida.`)
  }
  const h = Number(trimmed.slice(11, 13))
  const min = Number(trimmed.slice(14, 16))
  const s = Number(trimmed.slice(17, 19))
  if (h > 23 || min > 59 || s > 59) {
    throw badShape(`Cuerpo inválido: ${where} no es una fecha/hora válida.`)
  }
  if (Number.isNaN(secondsOfDay(trimmed))) {
    throw badShape(`Cuerpo inválido: ${where} no es una fecha/hora válida.`)
  }
}

/**
 * Resuelve `planilla` (id o título exacto, case-insensitive) a la tarea.
 * 0 coincidencias → NOT_FOUND; >1 por título → AMBIGUOUS (usar el id);
 * archivada → ARCHIVED.
 */
export async function resolveIngestTask(planilla: string): Promise<Task> {
  const byId = await getTaskById(planilla)
  if (byId) {
    if (byId.archivedAt) throw new SheetsIngestError("ARCHIVED", "La planilla está archivada.")
    return byId
  }
  const wanted = planilla.trim().toLowerCase()
  const matches = (await listTasks()).filter((task) => task.title.trim().toLowerCase() === wanted)
  if (matches.length === 0) throw new SheetsIngestError("NOT_FOUND", "Planilla no encontrada.")
  if (matches.length > 1) {
    throw new SheetsIngestError("AMBIGUOUS", "Hay varias tareas con ese título: usa el id.")
  }
  if (matches[0].archivedAt) throw new SheetsIngestError("ARCHIVED", "La planilla está archivada.")
  return matches[0]
}

type SheetRowInput = {
  memberId: string
  date: string
  result: string
  timestampStart: string | null
  timestampEnd: string | null
  elapsedSeconds: number | null
  sortOrder: number
  detailJson: string | null
  offeringAttValorDecision: string | null
  rivalAttValorDecision: string | null
  productId: string | null
}

/** Lee una clave de extras con varios alias (case-insensitive), como el CSV. */
function extrasPick(
  extras: Record<string, string | number | boolean | null> | undefined,
  ...names: string[]
): string | null {
  if (!extras) return null
  const lower = new Map<string, string | number | boolean | null>()
  for (const key of Object.keys(extras)) lower.set(key.toLowerCase(), extras[key])
  for (const name of names) {
    const value = lower.get(name.toLowerCase())
    if (value === undefined || value === null) continue
    const text = String(value).trim()
    if (text) return text
  }
  return null
}

/**
 * detail_json determinista del push: iniciativa + intento + resto de extras
 * (sin las claves que ya tienen columna propia). Claves ordenadas para que
 * el reenvío byte-idéntico dedupee igual que el CSV.
 *
 * 1688 (apps-script/mirror-push-1688.gs) manda DETAIL (= detail.detail, la
 * misma columna que lee el CSV) más el contexto MSO_* / OFFERING_* como
 * resto de extras: caen acá sin código extra (verificado, sin cambios para
 * M6 — su script solo manda FINAL_RESULT/PRODUCT/SITE, todas reservadas).
 */
function buildDetailJson(row: SheetsIngestRow): string | null {
  const reserved = new Set(
    [
      "result",
      "final_result",
      "decision",
      "resultado_amazon",
      "resultado_temu",
      "resultado_falabella",
      "global_user_product_id",
      "product_id",
      "user_product_id",
      "sit_site_id",
      "site_id",
      "site",
      "offering_att_valor_decision",
      "offering",
      "rival_att_valor_decision",
      "rival",
      "detail",
    ].map((k) => k.toLowerCase()),
  )
  const detail: Record<string, string | number | boolean | null> = {}
  if (typeof row.iniciativa === "string") detail.iniciativa = row.iniciativa
  if (typeof row.intento !== "undefined") detail.intento = row.intento
  const rawDetail = extrasPick(row.extras, "detail")
  if (rawDetail) detail.detail = rawDetail
  if (row.extras) {
    for (const key of Object.keys(row.extras).sort()) {
      if (reserved.has(key.toLowerCase())) continue
      detail[key] = row.extras[key]
    }
  }
  return Object.keys(detail).length > 0 ? JSON.stringify(detail) : null
}

/**
 * Mapea las filas del push al formato interno de `task_sheet_rows` (el mismo
 * que produce el parseo CSV): resuelve miembro (alias manual, si no
 * auto-match global con la misma regla del sync), normaliza timestamps con
 * las mismas funciones y aplica el mismo gate de duplicados del origen por
 * producto (+site en M6) y el mismo corte SYNC_FROM_DATE.
 *
  * Filas con mail sin miembro mapeado NO fallan el lote: se omiten y se
  * devuelven en `omitidas` ([{ mail, filas }]) para que el caller avance su
  * estado sin reintentar para siempre (mismos mails no mapeados cada tick).
  * Las anteriores al corte se omiten en silencio (histórico
  * sellado, igual que el sync).
  */
export async function mapIngestRows(
  task: Task,
  body: SheetsIngestBody,
): Promise<{ inputs: SheetRowInput[]; omitidas: Array<{ mail: string; filas: number }>; autoMatchedLinks: number }> {
  const members = await listTaskSheetMembers(task.id)
  const aliasToMember = new Map(members.map((m) => [m.sheetUser.trim().toLowerCase(), m.memberId]))
  const autoMatchCache = new Map<string, string | null>()
  const seenProducts = new Set<string>()
  const perSiteCounting = isPerSiteCounting(task)
  const baseOrder = body.desdeFila ?? 1
  // `fila` explícita por fila: el slot físico real del espejo. Sin ella se
  // mantiene el offset de página legacy (`desdeFila + index`), que sólo es
  // correcto si las filas de la página son contiguas.
  const sortOrderOf = (row: SheetsIngestRow, index: number): number =>
    typeof row.fila === "number" ? row.fila : baseOrder + index

  const inputs: SheetRowInput[] = []
  const unmatched = new Map<string, number>()
  let autoMatchedLinks = 0

  for (let index = 0; index < body.filas.length; index += 1) {
    const fila = body.filas[index]
    const key = fila.mail.toLowerCase()
    let memberId = aliasToMember.get(key)
    if (!memberId) {
      const canonical = normalizePersonName(fila.mail)
      let cached = canonical ? autoMatchCache.get(canonical) : undefined
      if (cached === undefined) {
        const auto = canonical ? await getMemberByPersonGlobal(canonical) : undefined
        cached = auto?.id ?? null
        if (canonical) autoMatchCache.set(canonical, cached)
      }
      if (cached) {
        memberId = cached
        aliasToMember.set(key, memberId)
        await upsertTaskSheetMember(task.id, memberId, fila.mail)
        autoMatchedLinks += 1
      }
    }
    if (!memberId) {
      unmatched.set(fila.mail, (unmatched.get(fila.mail) ?? 0) + 1)
      continue
    }

    const date = fila.inicio.slice(0, 10)
    if (!isISODate(date) || date < SYNC_FROM_DATE) continue

    // Resultado con la MISMA clasificación del CSV (`classifyResult`): el
    // push puede traer la columna cruda en extras (FINAL_RESULT/DECISION…);
    // ausente → "done" (el push ya aplica el gate de estado en origen: solo
    // envía filas trabajadas). "omitted" se descarta entero, igual que el CSV.
    const rawResult = extrasPick(
      rowExtrasOf(fila),
      "final_result",
      "decision",
      "resultado_amazon",
      "resultado_temu",
      "resultado_falabella",
      "result",
    )
    const result = rawResult === null ? "done" : classifyResult(rawResult)
    if (result === "omitted") continue

    const timestampStart = normalizeTimestamp(fila.inicio, date)
    const timestampEnd = normalizeTimestamp(fila.fin, date)
    if (!timestampStart || !timestampEnd) continue

    // Duplicados del origen por producto (misma regla del sync + dedupe
    // product-aware 2026-09-30): producto trimmed non-empty integra la clave,
    // si no fallback span-only (sin gate acá — el span-only colapsa después en
    // `dedupeIdenticalRowSpans`). En el push cada fila ya es un resultado
    // (Apps Script aplana los multi-site), así que la clave suma el resultado:
    // mismo producto con distinto resultado SÍ cuenta (paridad Price
    // Validation); en M6 suma el site, igual que el sync. Filas lot-batch con
    // productos distintos se conservan (claves distintas).
    const rawProductId =
      extrasPick(rowExtrasOf(fila), "global_user_product_id", "product_id", "user_product_id") ?? null
    const productId = rawProductId?.trim() ? rawProductId.trim() : null
    if (productId) {
      const site = extrasPick(rowExtrasOf(fila), "sit_site_id", "site_id", "site") ?? ""
      const productKey = perSiteCounting
        ? `${memberId}|${date}|${productId}|${site}|${result}`
        : `${memberId}|${date}|${productId}|${result}`
      if (seenProducts.has(productKey)) continue
      seenProducts.add(productKey)
    }

    inputs.push({
      memberId,
      date,
      result,
      timestampStart,
      timestampEnd,
      elapsedSeconds: parseElapsed(fila.inicio, fila.fin),
      sortOrder: sortOrderOf(fila, index),
      detailJson: buildDetailJson(fila),
      offeringAttValorDecision:
        extrasPick(rowExtrasOf(fila), "offering_att_valor_decision", "offering") ?? null,
      rivalAttValorDecision: extrasPick(rowExtrasOf(fila), "rival_att_valor_decision", "rival") ?? null,
      productId,
    })
  }

  if (unmatched.size > 0) {
    void 0
  }
  const omitidas = [...unmatched.entries()].map(([mail, filas]) => ({ mail, filas }))
  return { inputs, omitidas, autoMatchedLinks }
}

function rowExtrasOf(row: SheetsIngestRow): Record<string, string | number | boolean | null> | undefined {
  return row.extras
}

export type SheetsIngestResult = {
  insertadas: number
  /**
   * Fechas ENCOLADAS para el drain de recompute (no recalculadas en el push —
   * ver la cabecera del módulo). Se mantiene el nombre del contrato HTTP
   * porque el Apps Script lo consume como "hubo trabajo que procesar".
   */
  fechasRecalculadas: string[]
  omitidas: Array<{ mail: string; filas: number }>
  /** Filas que llegaron a un slot ya ocupado por otro contenido (ver 092). */
  colisiones: number
  /** Subconjunto de `colisiones` que encontró un slot libre. */
  slotsReasignados: number
}

/**
 * Pipeline del push: valida → resuelve tarea → mapea al formato interno →
 * inserta idempotente (resolviendo colisiones de slot) → ENCOLA las fechas
 * afectadas para el drain → estampa el sync. NO recalcula: ver la cabecera
 * del módulo y `drainRecomputeQueue`. Lanza SheetsIngestError con mensajes
 * seguros.
 */
export async function ingestSheetPush(body: SheetsIngestBody): Promise<SheetsIngestResult> {
  const task = await resolveIngestTask(body.planilla)
  const { inputs, omitidas, autoMatchedLinks } = await mapIngestRows(task, body)
  if (inputs.length === 0) {
    const syncStamp = new Date().toISOString()
    try {
      if (autoMatchedLinks === 0) {
        await touchTaskSheetDerivedComputedAt(task.id, task.sheetContentVersion ?? 0, syncStamp)
      }
    } catch {
      // No-op push must not force a historical rebuild; missing payload is healed on demand.
    }
    await setTaskLastSyncedAt(task.id, syncStamp)
    if (autoMatchedLinks > 0) invalidateTaskSheetDerivedCache(task.id)
    return { insertadas: 0, fechasRecalculadas: [], omitidas, colisiones: 0, slotsReasignados: 0 }
  }

  const { inserted, updated, colisiones, slotsReasignados } = await insertSheetRows(task.id, inputs)
  const affectedDates = [...new Set(inputs.map((row) => row.date))].sort()
  const changed = inserted > 0 || updated > 0
  // Un solo sello para el enqueue (y para el sync).
  const syncStamp = new Date().toISOString()
  // U3a-1: el encolado es INCONDICIONAL por página, no "sólo si hubo filas
  // nuevas". El INSERT de filas y el enqueue son dos escrituras separadas (el
  // insert no corre en una transacción que podamos compartir; ver
  // `insertSheetRowsDrizzle`: SELECT + INSERT por fila + backfill por chunk),
  // así que un corte entre ambas deja filas escritas sin recompute. Encolar
  // SIEMPRE es la única forma de que el reenvío cure ese estado: un push
  // duplicado (todas las filas ya existían, `changed === false`) vuelve a
  // pedir las fechas de la página y el drain las recalcula. El encolado es
  // idempotente por (task_id, date) y sólo refresca `requested_at`.
  //
  // Desacoplar INSERT de RECOMPUTE: el push sólo encola; el drain corre un
  // `recomputeTaskSheetDates` por tarea con la unión de las fechas pendientes.
  await enqueueRecomputeDates(task.id, affectedDates)
  if (!changed) {
    // NO se toca `task_sheet_derived.computed_at` cuando el push SÍ cambió
    // algo: los stats de esas fechas todavía no están recalculados, y estampar
    // el payload como fresco le mentiría al gate de frescura del render (lo
    // serviría rancio por hasta 60 s). Sin sello, el render cae al recálculo
    // completo y se auto-cura si el drain no llegara a correr. Un push
    // duplicado, en cambio, no cambió los inputs del derivado: se mantiene el
    // sello para no forzar un rebuild histórico.
    try {
      if (autoMatchedLinks === 0) {
        await touchTaskSheetDerivedComputedAt(task.id, task.sheetContentVersion ?? 0, syncStamp)
      }
    } catch {
      // A duplicate-only push changes only last_synced_at, not derived inputs.
    }
  }
  await setTaskLastSyncedAt(task.id, syncStamp)
  if (changed || autoMatchedLinks > 0) invalidateTaskSheetDerivedCache(task.id)
  return {
    insertadas: inserted,
    // El contrato del ACK NO cambia: `fechasRecalculadas` sigue significando
    // "el push trajo trabajo nuevo" (filas insertadas o backfilleadas), no
    // "lo que se encoló internamente". Un reenvío 100% duplicado sigue
    // devolviendo [] aunque por dentro haya re-pedido la fecha.
    fechasRecalculadas: changed ? affectedDates : [],
    omitidas,
    colisiones,
    slotsReasignados,
  }
}
