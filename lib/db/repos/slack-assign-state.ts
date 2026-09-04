/**
 * Estado diario del saludo de asignaciones por Slack (migration 054).
 *
 * notifyAssignedTasks saluda UNA vez por persona y día; desde la 2da
 * asignación del día usa variantes cortas rotando. Como Vercel es
 * serverless, el estado persiste acá y no en memoria: una fila por
 * (person_id, fecha ART) con el contador de seguimientos ya enviados.
 */
import { mutate, queryOne } from "../query"
import type { SlackAssignGreetedRow } from "../schema"

/**
 * Registra una notificación de asignación de hoy y devuelve cómo venía la
 * persona: greetedBefore=false → toca saludo (primera del día);
 * followupIndex = variante a usar ((followups ya enviados) % variantes).
 * Crea la fila si no existe. Best-effort: si la BD falla, el llamador
 * decide el fallback (saludar, como antes de que existiera estado).
 */
export async function recordAssignNotified(
  personId: string,
  date: string,
): Promise<{ greetedBefore: boolean; followupIndex: number }> {
  const existing = await queryOne<Pick<SlackAssignGreetedRow, "followups">>(
    "SELECT followups FROM slack_assign_greeted WHERE person_id = ? AND date = ?",
    [personId, date],
  )
  const now = new Date().toISOString()
  if (!existing) {
    await mutate(
      "INSERT INTO slack_assign_greeted (person_id, date, followups, updated_at) VALUES (?, ?, 0, ?)",
      [personId, date, now],
    )
    return { greetedBefore: false, followupIndex: 0 }
  }
  await mutate("UPDATE slack_assign_greeted SET followups = followups + 1, updated_at = ? WHERE person_id = ? AND date = ?", [
    now,
    personId,
    date,
  ])
  return { greetedBefore: true, followupIndex: existing.followups }
}
