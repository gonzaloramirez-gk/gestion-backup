/**
 * Slack absence alerts repository — estado del tracker de ausencias viva
 * (migración 055). Una fila por (persona, día ART): el worker la consulta
 * en cada tick para decidir el primer aviso (> 25 min) y los re-avisos
 * (+ 5 min acumulados). Si la persona retoma actividad, el episodio se
 * resetea (episode_start cambia → el estado se reinicia).
 */
import { mutate, query, queryOne } from "../query"
import type { SlackAbsenceAlertRow } from "../schema"

export type SlackAbsenceAlert = {
  personId: string
  artDate: string
  displayName: string
  celulas: string[]
  /** "YYYY-MM-DD HH:MM:SS" ART — fin de la última actividad del episodio. */
  episodeStart: string
  taskLabel: string
  lastAlertedSeconds: number
  alertCount: number
}

function toAlert(row: SlackAbsenceAlertRow): SlackAbsenceAlert {
  return {
    personId: row.person_id,
    artDate: row.art_date,
    displayName: row.display_name,
    celulas: (row.celulas ?? "").split(",").filter((c) => c.trim() !== ""),
    episodeStart: row.episode_start,
    taskLabel: row.task_label,
    lastAlertedSeconds: Number(row.last_alerted_seconds) || 0,
    alertCount: Number(row.alert_count) || 0,
  }
}

export async function getAbsenceAlert(personId: string, artDate: string): Promise<SlackAbsenceAlert | undefined> {
  const row = await queryOne<SlackAbsenceAlertRow>(
    "SELECT * FROM slack_absence_alerts WHERE person_id = ? AND art_date = ?",
    [personId, artDate],
  )
  return row ? toAlert(row) : undefined
}

export async function upsertAbsenceAlert(alert: SlackAbsenceAlert): Promise<void> {
  await mutate(
    `INSERT INTO slack_absence_alerts
       (person_id, art_date, display_name, celulas, episode_start, task_label, last_alerted_seconds, alert_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (person_id, art_date) DO UPDATE SET
       display_name = excluded.display_name,
       celulas = excluded.celulas,
       episode_start = excluded.episode_start,
       task_label = excluded.task_label,
       last_alerted_seconds = excluded.last_alerted_seconds,
       alert_count = excluded.alert_count,
       updated_at = excluded.updated_at`,
    [
      alert.personId,
      alert.artDate,
      alert.displayName,
      alert.celulas.join(","),
      alert.episodeStart,
      alert.taskLabel,
      alert.lastAlertedSeconds,
      alert.alertCount,
      new Date().toISOString(),
    ],
  )
}

/** El episodio terminó (la persona volvió): borrar para que la próxima ausencia arranque de cero. */
export async function deleteAbsenceAlert(personId: string, artDate: string): Promise<void> {
  await mutate("DELETE FROM slack_absence_alerts WHERE person_id = ? AND art_date = ?", [personId, artDate])
}

/** Limpieza de días viejos: cada corrida borra lo anterior al día en curso. */
export async function deleteAbsenceAlertsBefore(artDate: string): Promise<void> {
  await mutate("DELETE FROM slack_absence_alerts WHERE art_date < ?", [artDate])
}

/** Conteo rápido para logs/tests. */
export async function listAbsenceAlerts(artDate: string): Promise<SlackAbsenceAlert[]> {
  const rows = await query<SlackAbsenceAlertRow>(
    "SELECT * FROM slack_absence_alerts WHERE art_date = ? ORDER BY display_name ASC",
    [artDate],
  )
  return rows.map(toAlert)
}
