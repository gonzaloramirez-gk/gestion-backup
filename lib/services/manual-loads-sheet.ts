/**
 * Push de la carga manual hacia la hoja `Events` (Google Sheets API v4).
 *
 * Este módulo solo corre en el WORKER (VPS/Dokploy). El web nunca habla con
 * Google: la página guarda en la DB y el drain del worker empuja. Por eso la
 * configuración vive únicamente en el `.env` del worker.
 *
 * Auth: service account (no el OAuth client del login). El cron corre sin
 * usuario presente, así que un refresh token de persona no sirve.
 *
 * Idempotencia: la hoja ya trae `client_event_id` (columna B). Antes de
 * escribir se REUBICA la fila por ese UUID. Nunca se confía en `sheet_row`
 * cacheado: el otro sistema que escribe esa hoja puede compactar o reordenar
 * filas y el índice guardado miente.
 */
import { GoogleAuth } from "google-auth-library"

import { buildSheetRow, DEFAULT_SHEET_TIME_ZONE, type SheetRowInput } from "@/lib/domain/manual-loads"
import { valuesOf, type ManualTaskLoad } from "@/lib/db/repos/manual-loads-switch"

const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets"
const SHEETS_WRITE_SCOPE = "https://www.googleapis.com/auth/spreadsheets"

/** Corto y con status: el body crudo de Google nunca viaja al cliente. */
export class ManualLoadsSheetError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = "ManualLoadsSheetError"
  }
}

export type SheetConfig = { spreadsheetId: string; tab: string; timeZone: string }

/**
 * Env del worker. `GOOGLE_SHEETS_TAB` default `Events`; el `gid` de la URL de
 * Docs NO sirve para la API (necesita el título de la pestaña).
 * `GOOGLE_SHEETS_TIMEZONE` default `America/Bogota`: tiene que coincidir con la
 * Configuración regional de la planilla, porque la columna A se escribe en esa
 * zona (no en ART).
 */
export function sheetConfig(): SheetConfig {
  const spreadsheetId = (process.env.GOOGLE_SHEETS_SPREADSHEET_ID ?? "").trim()
  if (!spreadsheetId) {
    throw new ManualLoadsSheetError(
      "Falta GOOGLE_SHEETS_SPREADSHEET_ID en el .env del worker.",
      500,
    )
  }
  const tab = (process.env.GOOGLE_SHEETS_TAB ?? "Events").trim() || "Events"
  const timeZone = (process.env.GOOGLE_SHEETS_TIMEZONE ?? "").trim() || DEFAULT_SHEET_TIME_ZONE
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone }).format(new Date())
  } catch {
    throw new ManualLoadsSheetError(
      `GOOGLE_SHEETS_TIMEZONE inválida: "${timeZone}". Usá una zona IANA (ej. America/Bogota).`,
      500,
    )
  }
  return { spreadsheetId, tab, timeZone }
}

function serviceAccountCredentials(): { client_email: string; private_key: string } {
  const b64 = (process.env.GOOGLE_SHEETS_SA_JSON_B64 ?? "").trim()
  const raw = b64
    ? Buffer.from(b64, "base64").toString("utf8")
    : (process.env.GOOGLE_SHEETS_SA_JSON ?? "").trim()
  if (!raw) {
    throw new ManualLoadsSheetError(
      "Falta GOOGLE_SHEETS_SA_JSON_B64 (o GOOGLE_SHEETS_SA_JSON) en el .env del worker.",
      500,
    )
  }
  let parsed: { client_email?: string; private_key?: string }
  try {
    parsed = JSON.parse(raw) as { client_email?: string; private_key?: string }
  } catch {
    throw new ManualLoadsSheetError("El JSON de la service account no es JSON válido.", 500)
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw new ManualLoadsSheetError(
      "El JSON de la service account no tiene client_email/private_key.",
      500,
    )
  }
  return { client_email: parsed.client_email, private_key: parsed.private_key }
}

let cachedAuth: GoogleAuth | null = null

/**
 * Access token de la service account, cacheado en el proceso. Si la
 * obtención falla, se descarta el cliente cacheado: un error transitorio de
 * Google no debe envenenar el worker hasta el próximo deploy.
 */
async function tokenFromEnv(): Promise<string> {
  if (!cachedAuth) {
    cachedAuth = new GoogleAuth({
      credentials: serviceAccountCredentials(),
      scopes: [SHEETS_WRITE_SCOPE],
    })
  }
  try {
    const client = await cachedAuth.getClient()
    const { token } = await client.getAccessToken()
    if (!token) throw new ManualLoadsSheetError("Google no devolvió access token.", 500)
    return token
  } catch (error) {
    cachedAuth = null
    throw error
  }
}

/** Dependencias inyectables (los tests no tocan la red ni las credenciales). */
export type SheetsTransport = {
  fetchFn?: typeof fetch
  getAccessToken?: () => Promise<string>
}

/** `Events!A:O` — la API pide el TÍTULO, no el gid de la URL. */
function sheetRange(tab: string, a1: string): string {
  const safe = /^[A-Za-z0-9_]+$/.test(tab) ? tab : `'${tab.replace(/'/g, "''")}'`
  return `${safe}!${a1}`
}

async function callSheets<T>(
  url: string,
  init: RequestInit,
  transport: SheetsTransport,
): Promise<T> {
  const fetchFn = transport.fetchFn ?? fetch
  const token = transport.getAccessToken ? await transport.getAccessToken() : await tokenFromEnv()
  const response = await fetchFn(url, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  })
  if (!response.ok) {
    let fragment = ""
    try {
      fragment = (await response.text()).slice(0, 200)
    } catch {
      // sin body → el status alcanza
    }
    throw new ManualLoadsSheetError(`Sheets API ${response.status}: ${fragment}`, response.status)
  }
  return (await response.json()) as T
}

/**
 * Número de fila donde vive ese `client_event_id` (columna B), o null.
 * Devuelve TODAS las coincidencias: si hay duplicados de una corrida vieja,
 * el caller actualiza la primera y lo deja en el log.
 */
export async function locateRowsByEventId(
  clientEventId: string,
  transport: SheetsTransport = {},
  config: SheetConfig = sheetConfig(),
): Promise<number[]> {
  const range = encodeURIComponent(sheetRange(config.tab, "B:B"))
  const data = await callSheets<{ values?: string[][] }>(
    `${SHEETS_API}/${config.spreadsheetId}/values/${range}`,
    { method: "GET" },
    transport,
  )
  const rows = data.values ?? []
  const matches: number[] = []
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]?.[0] === clientEventId) matches.push(index + 1)
  }
  return matches
}

/** Append de UNA fila A-O. Devuelve el número de fila real (para el update). */
export async function appendSheetRow(
  row: Array<string | number>,
  transport: SheetsTransport = {},
  config: SheetConfig = sheetConfig(),
): Promise<number> {
  const range = encodeURIComponent(sheetRange(config.tab, "A:O"))
  // insertDataOption=OVERWRITE (NO INSERT_ROWS): escribimos en la próxima fila
  // vacía de la tabla y conservamos SU formato. Con INSERT_ROWS Google inserta
  // una fila nueva y le copia el estilo de la de arriba — debajo de un header
  // formateado eso produce filas con negrita y fondo azul. OVERWRITE nunca pisa
  // datos: "próxima fila vacía" es, por definición, una fila sin valores en A:O.
  const data = await callSheets<{ updates?: { updatedRange?: string } }>(
    `${SHEETS_API}/${config.spreadsheetId}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=OVERWRITE`,
    { method: "POST", body: JSON.stringify({ values: [row] }) },
    transport,
  )
  const updatedRange = data.updates?.updatedRange ?? ""
  const match = /![A-Z]+(\d+):/.exec(updatedRange)
  if (match) return Number(match[1])
  // Sin rango parseable: reubicamos por UUID en vez de adivinar.
  const located = await locateRowsByEventId(String(row[1] ?? ""), transport, config)
  if (located.length === 0) {
    throw new ManualLoadsSheetError("El append no devolvió la fila y no se pudo reubicar.", 500)
  }
  return located[located.length - 1]
}

/** Update in-place de una corrección del mismo día. */
export async function updateSheetRow(
  rowNumber: number,
  row: Array<string | number>,
  transport: SheetsTransport = {},
  config: SheetConfig = sheetConfig(),
): Promise<void> {
  const range = encodeURIComponent(sheetRange(config.tab, `A${rowNumber}:O${rowNumber}`))
  await callSheets(
    `${SHEETS_API}/${config.spreadsheetId}/values/${range}?valueInputOption=USER_ENTERED`,
    { method: "PUT", body: JSON.stringify({ values: [row] }) },
    transport,
  )
}

/**
 * Empuja una carga: reubica por UUID y actualiza si existe, si no appendea.
 * Devuelve la fila de la hoja donde quedó el dato.
 */
export async function pushLoadToSheet(
  load: ManualTaskLoad,
  workerEmail: string,
  transport: SheetsTransport = {},
  config: SheetConfig = sheetConfig(),
): Promise<number> {
  const input: SheetRowInput = {
    submittedAt: load.createdAt,
    timeZone: config.timeZone,
    clientEventId: load.clientEventId,
    workerEmail,
    teamOwner: load.teamOwner,
    bu: load.bu,
    track: load.track,
    activity: load.activity,
    values: valuesOf(load),
  }
  const row = buildSheetRow(input)
  const located = await locateRowsByEventId(load.clientEventId, transport, config)
  if (located.length > 1) {
    console.warn(
      `[manual-loads] ${load.clientEventId} aparece ${located.length} veces en ${config.tab}; se actualiza la fila ${located[0]}`,
    )
  }
  if (located.length > 0) {
    await updateSheetRow(located[0], row, transport, config)
    return located[0]
  }
  return appendSheetRow(row, transport, config)
}

/**
 * Diagnóstico del contrato hoja↔env: qué pestañas existen y con qué gid.
 * Lo usa el script de seed para verificar que el título configurado existe
 * (el `gid` de la URL no es direccionable por la API).
 */
export async function describeSpreadsheet(
  transport: SheetsTransport = {},
  config: SheetConfig = sheetConfig(),
): Promise<Array<{ sheetId: number; title: string }>> {
  const data = await callSheets<{
    sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>
  }>(
    `${SHEETS_API}/${config.spreadsheetId}?fields=sheets.properties`,
    { method: "GET" },
    transport,
  )
  return (data.sheets ?? [])
    .map((sheet) => ({
      sheetId: Number(sheet.properties?.sheetId ?? -1),
      title: String(sheet.properties?.title ?? ""),
    }))
    .filter((sheet) => sheet.title.length > 0)
}
