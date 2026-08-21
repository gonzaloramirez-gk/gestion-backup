/**
 * Cliente de Google Calendar (solo lectura, Fase 2 google-calendar-meetings).
 *
 * Usa el OAuth2Client de google-auth-library (ya instalado) para refrescar el
 * access token desde el refresh token persistido, y llama a la API REST de
 * Calendar v3 con fetch — evita agregar la dependencia pesada `googleapis`.
 *
 * Errores:
 *  - `RevokedTokenError`: el refresh token fue revocado/inválido (invalid_grant)
 *    → el orquestador limpia la vinculación y avisa al supervisor.
 *  - `CalendarRateLimitError`: HTTP 429 → el orquestador reintenta en el
 *    próximo tick (best-effort, sin romper el sync).
 */
import { OAuth2Client } from "google-auth-library"

import { getGoogleConfig } from "@/lib/services/google-auth"

export class RevokedTokenError extends Error {
  constructor() {
    super("Google Calendar token revocado o inválido.")
    this.name = "RevokedTokenError"
  }
}

export class CalendarRateLimitError extends Error {
  constructor() {
    super("Google Calendar rate limit (429).")
    this.name = "CalendarRateLimitError"
  }
}

/** Evento de Calendar normalizado (solo los relevantes: confirmed + con hora). */
export type CalendarEvent = {
  id: string
  title: string | null
  start: string
  end: string
  status: string
}

/** Access token fresco a partir del refresh token (maneja invalid_grant). */
export async function getCalendarAccessToken(refreshToken: string): Promise<string> {
  const { clientId, clientSecret } = getGoogleConfig()
  const auth = new OAuth2Client({ clientId, clientSecret })
  auth.setCredentials({ refresh_token: refreshToken })
  try {
    const { token } = await auth.getAccessToken()
    if (!token) throw new Error("No access token.")
    return token
  } catch (error) {
    // invalid_grant = refresh token revocado/inválido.
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes("invalid_grant")) throw new RevokedTokenError()
    throw error
  }
}

/** Eventos confirmados del día (singleEvents expande las recurrentes). */
export async function listDayEvents(
  accessToken: string,
  timeMin: string,
  timeMax: string,
): Promise<CalendarEvent[]> {
  const params = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    timeMin,
    timeMax,
    maxResults: "250",
  })
  const response = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  )

  if (response.status === 429) throw new CalendarRateLimitError()
  if (response.status === 401) throw new RevokedTokenError()
  if (!response.ok) {
    throw new Error(`Google Calendar error HTTP ${response.status}.`)
  }

  const data = (await response.json()) as {
    items?: Array<{
      id?: string
      summary?: string | null
      status?: string
      start?: { dateTime?: string }
      end?: { dateTime?: string }
    }>
  }

  return (data.items ?? [])
    .filter((e) => e.status === "confirmed" && Boolean(e.start?.dateTime && e.end?.dateTime))
    .map((e) => ({
      id: e.id!,
      title: e.summary ?? null,
      start: e.start!.dateTime!,
      end: e.end!.dateTime!,
      status: e.status!,
    }))
}
