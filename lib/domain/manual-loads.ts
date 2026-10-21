/**
 * Carga manual de tareas no trackeadas — reglas PURAS (sin DB, sin red).
 *
 * El formulario (client) y la validación (server) comparten este módulo a
 * propósito: qué campos pide cada actividad no puede vivir en dos listas que
 * se desincronicen. Agregar una iniciativa nueva es agregar una entrada a
 * `ACTIVITY_FIELDS` + sus labels, nada más.
 *
 * Las columnas de la hoja `Events` son EXTERNAS (las escribe también otro
 * sistema). El orden de `buildSheetRow` es un contrato: A-O, tal cual.
 */
import { APP_TIMEZONE } from "./date"

/** Actividades habilitadas hoy: cada una pide campos distintos. */
export type ManualLoadActivity = "reverse_search" | "regular_tag"

export type ManualLoadFieldKey =
  | "quantity"
  | "found"
  | "not_found"
  | "hard_match"
  | "soft_match"
  | "no_match"

export type ManualLoadValues = Record<ManualLoadFieldKey, number | null>

/** Qué campos se piden (y se escriben) por actividad. */
export const ACTIVITY_FIELDS: Record<ManualLoadActivity, readonly ManualLoadFieldKey[]> = {
  reverse_search: ["quantity", "found", "not_found"],
  regular_tag: ["quantity", "not_found", "hard_match", "soft_match"],
}

export const ACTIVITY_LABELS: Record<ManualLoadActivity, string> = {
  reverse_search: "Reverse search",
  regular_tag: "Regular tag",
}

export const FIELD_LABELS: Record<ManualLoadFieldKey, string> = {
  quantity: "Cantidad",
  found: "Encontradas",
  not_found: "No encontradas",
  hard_match: "Hard match",
  soft_match: "Soft match",
  no_match: "No match",
}

/** Tope de sanidad: un typo de teclado (216000000) no debería entrar. */
export const MAX_MANUAL_LOAD_VALUE = 1_000_000

/** Todos los campos numéricos, en el orden de las columnas de la hoja. */
export const MANUAL_LOAD_FIELD_KEYS: readonly ManualLoadFieldKey[] = [
  "quantity",
  "found",
  "not_found",
  "hard_match",
  "soft_match",
  "no_match",
]

const FIELD_ORDER = MANUAL_LOAD_FIELD_KEYS

/**
 * Estado que devuelve la server action al form (`useActionState`). Vive acá y
 * no en el archivo "use server" para no exportar nada que no sea async.
 */
export type ManualLoadFormState =
  | { status: "idle" }
  | { status: "saved"; values: ManualLoadValues; warnings: string[] }
  | { status: "error"; errors: string[] }

export function isManualLoadActivity(value: string): value is ManualLoadActivity {
  return value === "reverse_search" || value === "regular_tag"
}

export function emptyValues(): ManualLoadValues {
  return {
    quantity: null,
    found: null,
    not_found: null,
    hard_match: null,
    soft_match: null,
    no_match: null,
  }
}

/**
 * "" / null → null (campo vacío); texto no numérico → "invalid" (el caller
 * decide el mensaje). Solo enteros ≥ 0: no existen "media tarea".
 */
export function parseFieldValue(raw: string | null | undefined): number | null | "invalid" {
  const text = (raw ?? "").trim()
  if (text === "") return null
  if (!/^\d+$/.test(text)) return "invalid"
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value > MAX_MANUAL_LOAD_VALUE) return "invalid"
  return value
}

/** Aplica los campos de la actividad: fuera de ella todo queda null. */
export function normalizeValues(
  activity: ManualLoadActivity,
  values: Partial<Record<ManualLoadFieldKey, number | null>>,
): ManualLoadValues {
  const allowed = ACTIVITY_FIELDS[activity]
  const result = emptyValues()
  for (const key of FIELD_ORDER) {
    if (!allowed.includes(key)) continue
    const value = values[key]
    result[key] = typeof value === "number" ? value : null
  }
  return result
}

/**
 * `found` se deriva cuando no viene: cantidad − no encontradas. Es la regla
 * que muestran los datos reales (142 + 74 = 216) y ahorra que el usuario
 * tipee un número que ya conocemos.
 */
export function deriveValues(activity: ManualLoadActivity, values: ManualLoadValues): ManualLoadValues {
  const result = { ...values }
  if (activity === "reverse_search" && result.found === null && result.not_found !== null && result.quantity !== null) {
    const derived = result.quantity - result.not_found
    if (derived >= 0) result.found = derived
  }
  return result
}

export type ManualLoadValidation = {
  errors: string[]
  /** Avisos que NO bloquean: la carga avanza igual. */
  warnings: string[]
  values: ManualLoadValues
}

/**
 * Valida la carga completa. Los warnings existen porque no tenemos certeza
 * de que las sumas cierren SIEMPRE (solo vimos un ejemplo): bloqueamos lo
 * imposible (vacío, negativo, no encontradas > cantidad) y avisamos de lo
 * sospechoso.
 */
export function validateManualLoad(
  activity: ManualLoadActivity,
  raw: Partial<Record<ManualLoadFieldKey, number | null>>,
): ManualLoadValidation {
  const errors: string[] = []
  const warnings: string[] = []
  const values = normalizeValues(activity, raw)

  if (values.quantity === null) {
    errors.push("Falta la cantidad.")
  }
  if (values.not_found !== null && values.quantity !== null && values.not_found > values.quantity) {
    errors.push("Las no encontradas no pueden superar la cantidad.")
  }

  const derived = deriveValues(activity, values)

  if (activity === "reverse_search" && derived.found !== null && derived.not_found !== null && derived.quantity !== null) {
    if (derived.found + derived.not_found !== derived.quantity) {
      warnings.push("La cantidad no coincide con encontradas + no encontradas.")
    }
  }

  if (activity === "regular_tag") {
    const parts = [derived.not_found, derived.hard_match, derived.soft_match]
    const total = parts.reduce<number>((acc, part) => acc + (part ?? 0), 0)
    if (derived.quantity !== null && total !== derived.quantity) {
      warnings.push("La cantidad no coincide con no encontradas + hard match + soft match.")
    }
  }

  return { errors, warnings, values: derived }
}

// ---------------------------------------------------------------------------
// Hoja `Events` (contrato externo A-O)
// ---------------------------------------------------------------------------

const sheetTimestampFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: APP_TIMEZONE,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})

/** `19/10/2026 15:01:46` — el formato que ya usa la hoja (ART). */
export function formatSheetTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const parts: Record<string, string> = {}
  for (const part of sheetTimestampFormatter.formatToParts(date)) parts[part.type] = part.value
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`
}

/** `aorue@grupokelsoft.com` → `aorue` (columna D de la hoja). */
export function userIdFromEmail(email: string): string {
  return email.includes("@") ? email.slice(0, email.indexOf("@")) : email
}

export type SheetRowInput = {
  /** ISO del primer submit: una corrección conserva el timestamp original. */
  submittedAt: string
  clientEventId: string
  workerEmail: string
  teamOwner: string
  bu: string
  track: string
  activity: ManualLoadActivity
  values: ManualLoadValues
}

/**
 * Fila A-O de `Events`. Las columnas que no aplican van VACÍAS, nunca 0: un 0
 * inventado ensucia el reporte del otro sistema, que distingue "no hubo
 * hard match" de "esta actividad no tiene hard match".
 */
export function buildSheetRow(input: SheetRowInput): Array<string | number> {
  const { values } = input
  return [
    formatSheetTimestamp(input.submittedAt),
    input.clientEventId,
    input.workerEmail,
    userIdFromEmail(input.workerEmail),
    input.teamOwner,
    input.bu,
    input.track,
    input.activity,
    "", // OUTCOME: lo completa el sistema de origen, no nosotros.
    values.quantity ?? "",
    values.found ?? "",
    values.not_found ?? "",
    values.hard_match ?? "",
    values.soft_match ?? "",
    values.no_match ?? "",
  ]
}

/** Cantidad de columnas del contrato (A-O). */
export const SHEET_COLUMN_COUNT = 15
