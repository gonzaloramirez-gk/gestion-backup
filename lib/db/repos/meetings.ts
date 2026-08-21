/**
 * Meetings repository — reuniones de Google Calendar persistidas (solo
 * lectura, Fase 2 google-calendar-meetings). Cada refresh del día reemplaza
 * las reuniones de esa fecha por las que trae Google (borrar + reinsertar):
 * el unique_key de notificación usa google_event_id, así que la idempotencia
 * de las notificaciones no se pierde al re-persistir el mismo evento.
 */
import { randomUUID } from "node:crypto"

import { query, queryOne } from "../query"
import { getDb } from "../connection"
import type { MeetingRow } from "../schema"

export type Meeting = {
  id: string
  personId: string
  googleEventId: string
  title: string | null
  start: string
  end: string
  dateArt: string
  status: string
}

function toMeeting(row: MeetingRow): Meeting {
  return {
    id: row.id,
    personId: row.person_id,
    googleEventId: row.google_event_id,
    title: row.title,
    start: row.start,
    end: row.end,
    dateArt: row.date_art,
    status: row.status,
  }
}

/** Entrada nueva de Google (antes de persistir). */
export type MeetingInput = {
  googleEventId: string
  title: string | null
  start: string
  end: string
  status: string
}

/**
 * Reemplaza las reuniones de una persona en una fecha ART por la lista que
 * trae Google (transaccional). Devuelve los google_event_id que NO estaban
 * antes (reuniones nuevas) para la notificación.
 */
export async function replaceMeetingsForDay(
  personId: string,
  dateArt: string,
  meetings: MeetingInput[],
): Promise<{ newEventIds: string[] }> {
  const client = await getDb()
  const tx = await client.transaction("write")
  try {
    const prev = await tx.execute({
      sql: "SELECT google_event_id FROM person_meetings WHERE person_id = ? AND date_art = ?",
      args: [personId, dateArt],
    })
    const prevIds = new Set(prev.rows.map((r) => String((r as unknown as { google_event_id: string }).google_event_id)))

    await tx.execute({
      sql: "DELETE FROM person_meetings WHERE person_id = ? AND date_art = ?",
      args: [personId, dateArt],
    })

    const now = new Date().toISOString()
    const newEventIds: string[] = []
    for (const m of meetings) {
      if (!prevIds.has(m.googleEventId)) newEventIds.push(m.googleEventId)
      await tx.execute({
        sql: `INSERT INTO person_meetings
                (id, person_id, google_event_id, title, start, end, date_art, status, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          randomUUID(),
          personId,
          m.googleEventId,
          m.title,
          m.start,
          m.end,
          dateArt,
          m.status,
          now,
          now,
        ],
      })
    }
    await tx.commit()
    return { newEventIds }
  } catch (error) {
    await tx.rollback()
    throw error
  }
}

/** Reuniones de una persona en una fecha ART (para la exclusión de gaps). */
export async function listMeetingsByPersonAndDay(personId: string, dateArt: string): Promise<Meeting[]> {
  const rows = await query<MeetingRow>(
    "SELECT * FROM person_meetings WHERE person_id = ? AND date_art = ? ORDER BY start ASC",
    [personId, dateArt],
  )
  return rows.map(toMeeting)
}

/** Reuniones de varias personas en varias fechas (batch, para el sync). */
export async function listMeetingsByPersonsAndDates(
  personIds: string[],
  dateArts: string[],
): Promise<Meeting[]> {
  if (personIds.length === 0 || dateArts.length === 0) return []
  const p = personIds.map(() => "?").join(",")
  const d = dateArts.map(() => "?").join(",")
  const rows = await query<MeetingRow>(
    `SELECT * FROM person_meetings
     WHERE person_id IN (${p}) AND date_art IN (${d})
     ORDER BY person_id ASC, start ASC`,
    [...personIds, ...dateArts],
  )
  return rows.map(toMeeting)
}

/** Reuniones que caen dentro de [from, to] (activas o por empezar). */
export async function listMeetingsInWindow(from: string, to: string): Promise<Meeting[]> {
  const rows = await query<MeetingRow>(
    "SELECT * FROM person_meetings WHERE start < ? AND end > ? ORDER BY start ASC",
    [to, from],
  )
  return rows.map(toMeeting)
}

/** Reuniones de varias personas dentro de un rango de fechas ART (calendario admin). */
export async function listMeetingsByPersonsInRange(
  personIds: string[],
  fromDate: string,
  toDate: string,
): Promise<Meeting[]> {
  if (personIds.length === 0) return []
  const placeholders = personIds.map(() => "?").join(",")
  const rows = await query<MeetingRow>(
    `SELECT * FROM person_meetings
     WHERE person_id IN (${placeholders}) AND date_art BETWEEN ? AND ?
     ORDER BY person_id ASC, start ASC`,
    [...personIds, fromDate, toDate],
  )
  return rows.map(toMeeting)
}

/** Personas con calendario vinculado (refresh horario del worker). */
export async function listPersonsWithCalendar(): Promise<Array<{ id: string }>> {
  const rows = await query<{ id: string }>("SELECT id FROM people WHERE google_refresh_token IS NOT NULL")
  return rows
}

/** ¿La persona tiene el calendario vinculado? */
export async function personHasCalendar(personId: string): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM people WHERE id = ? AND google_refresh_token IS NOT NULL",
    [personId],
  )
  return (row?.n ?? 0) > 0
}
