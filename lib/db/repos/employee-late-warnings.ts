import { randomUUID } from "node:crypto"
import type { Transaction } from "@libsql/client"
import { getDb } from "../connection"
import { bumpWriteVersion, query, queryOne } from "../query"
import { arrivalPolicy, employeeWarningMessage, EMPLOYEE_WARNING_START } from "@/lib/domain/employee-late-warning"

export type EmployeeArrival = {
  person_id: string; local_date: string; week_start: string; first_at: string
  login_log_id: string; state: "pending" | "counted" | "excluded" | "error"; reason: string | null
}
export type EmployeeWarning = {
  id: string; person_id: string; week_start: string; local_date: string; first_at: string
  person_name: string; email: string | null; celula: string | null; weekly_count: number
  message: string; status: "pending" | "sending" | "sent" | "failed" | "uncertain"
  error: string | null; channel: string | null; slack_ts: string | null
  attempted_at: string | null; completed_at: string | null
}

let writeTail: Promise<void> = Promise.resolve()
const releases = new WeakMap<Transaction, () => void>()
/** Serialize native-client handles locally; DB transactions still enforce cross-instance safety. */
export async function employeeWriteTransaction(): Promise<Transaction> {
  const previous = writeTail
  let release!: () => void
  writeTail = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    const tx = await (await getDb()).transaction("write")
    releases.set(tx, release)
    return tx
  } catch (error) {
    release()
    throw error
  }
}

export function closeEmployeeTransaction(tx: Transaction): void {
  try { tx.close() } finally { releases.get(tx)?.(); releases.delete(tx) }
}

async function effectiveActivation(tx: Transaction): Promise<string | null> {
  const result = await tx.execute("SELECT value FROM employee_warning_meta WHERE key='activated_at'")
  const raw = result.rows[0]?.value
  const timestamp = raw == null ? NaN : Date.parse(String(raw))
  if (!Number.isFinite(timestamp)) return null
  return new Date(Math.max(timestamp, Date.parse(EMPLOYEE_WARNING_START))).toISOString()
}

/** Called in the SAME write transaction as successful login insertion. */
export async function captureEmployeeArrival(tx: Transaction, input: { personId: string; logId: string; at: string }): Promise<void> {
  const policy = arrivalPolicy(input.at)
  const activation = await effectiveActivation(tx)
  if (!activation || new Date(input.at).toISOString() < activation) return
  const nextDate = new Date(`${policy.date}T00:00:00.000Z`)
  nextDate.setUTCDate(nextDate.getUTCDate() + 1)
  const previous = await tx.execute({
    sql: "SELECT logged_in_at FROM login_logs WHERE person_id=? AND id<>? AND logged_in_at>=? AND logged_in_at<? ORDER BY logged_in_at, id LIMIT 1",
    args: [input.personId, input.logId, `${policy.date}T03:00:00.000Z`, `${nextDate.toISOString().slice(0, 10)}T03:00:00.000Z`],
  })
  const earlier = previous.rows[0]
  await tx.execute({
    sql: `INSERT INTO employee_login_days (person_id, local_date, week_start, first_at, login_log_id, state, reason)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(person_id, local_date) DO NOTHING`,
    args: [input.personId, policy.date, policy.weekStart, earlier ? String(earlier.logged_in_at) : input.at, input.logId, earlier ? "excluded" : "pending", earlier ? "earlier-login" : null],
  })
}

export function getEmployeeArrival(logId: string): Promise<EmployeeArrival | undefined> {
  return queryOne<EmployeeArrival>("SELECT * FROM employee_login_days WHERE login_log_id=?", [logId])
}

/**
 * Un ingreso tardío justificado deja de contar para el registro histórico del
 * empleado (migration 110): el día pasa de 'counted' a 'excluded' con motivo,
 * así no suma para las 3 tardanzas semanales ni para el aviso. Idempotente.
 * `localDate` es la jornada ART del día justificado.
 */
export async function excludeEmployeeLateDayForJustification(personId: string, localDate: string): Promise<number> {
  const tx = await employeeWriteTransaction()
  try {
    const changed = await tx.execute({
      sql: "UPDATE employee_login_days SET state='excluded', reason='justified-late' WHERE person_id=? AND local_date=? AND state='counted'",
      args: [personId, localDate],
    })
    await tx.commit()
    bumpWriteVersion()
    return changed.rowsAffected
  } catch (error) {
    await tx.rollback()
    throw error
  } finally { closeEmployeeTransaction(tx) }
}

/** Revierta la exclusión por justificación (al anular): el día vuelve a contar. */
export async function restoreEmployeeLateDayForJustification(personId: string, localDate: string): Promise<number> {
  const tx = await employeeWriteTransaction()
  try {
    const changed = await tx.execute({
      sql: "UPDATE employee_login_days SET state='counted', reason=NULL WHERE person_id=? AND local_date=? AND state='excluded' AND reason='justified-late'",
      args: [personId, localDate],
    })
    await tx.commit()
    bumpWriteVersion()
    return changed.rowsAffected
  } catch (error) {
    await tx.rollback()
    throw error
  } finally { closeEmployeeTransaction(tx) }
}

export async function employeeWarningDays(id: string): Promise<EmployeeArrival[]> {
  return query<EmployeeArrival>(`SELECT d.* FROM employee_login_days d JOIN employee_late_warning_logs w
    ON d.person_id=w.person_id AND d.week_start=w.week_start WHERE w.id=? AND w.status='pending' AND d.state='counted' ORDER BY d.local_date`, [id])
}

export async function blockEmployeeWarning(id: string, error: string): Promise<void> {
  const tx = await employeeWriteTransaction()
  try {
    await tx.execute({
      sql: "UPDATE employee_late_warning_logs SET status='failed',error=?,completed_at=? WHERE id=? AND status='pending'",
      args: [error, new Date().toISOString(), id],
    })
    await tx.commit()
    bumpWriteVersion()
  } catch (error) {
    await tx.rollback()
    throw error
  } finally { closeEmployeeTransaction(tx) }
}

/** Eligibility is computed before entering the transaction; finalization is CAS. */
export async function finalizeEmployeeArrival(logId: string, reason: string | null, failed = false): Promise<string | null> {
  const tx = await employeeWriteTransaction()
  try {
    const activation = await effectiveActivation(tx)
    const existing = (await tx.execute({ sql: "SELECT * FROM employee_login_days WHERE login_log_id=?", args: [logId] })).rows[0] as unknown as EmployeeArrival | undefined
    if (!activation || (existing && existing.first_at < activation)) {
      await tx.execute({ sql: "UPDATE employee_login_days SET state='excluded',reason='before-activation' WHERE login_log_id=? AND state='pending'", args: [logId] })
      await tx.commit()
      bumpWriteVersion()
      return null
    }
    const changed = await tx.execute({
      sql: "UPDATE employee_login_days SET state=?, reason=? WHERE login_log_id=? AND state='pending'",
      args: [failed ? "error" : reason ? "excluded" : "counted", reason, logId],
    })
    const day = changed.rowsAffected === 1
      ? (await tx.execute({ sql: "SELECT * FROM employee_login_days WHERE login_log_id=?", args: [logId] })).rows[0] as unknown as EmployeeArrival
      : undefined
    let warningId: string | null = null
    if (day && !reason && !failed) {
      const result = await tx.execute({ sql: "SELECT COUNT(*) AS n FROM employee_login_days WHERE person_id=? AND week_start=? AND state='counted' AND first_at>=?", args: [day.person_id, day.week_start, activation] })
      if (Number(result.rows[0].n) === 3) {
        const person = await tx.execute({ sql: "SELECT display_name, google_email FROM people WHERE id=?", args: [day.person_id] })
        const name = String(person.rows[0]?.display_name ?? day.person_id)
        const cell = await tx.execute({ sql: "SELECT u.celula FROM members m JOIN users u ON u.id=m.user_id WHERE m.person_id=? AND m.status='active' ORDER BY m.id LIMIT 1", args: [day.person_id] })
        const id = randomUUID()
        const inserted = await tx.execute({
          sql: `INSERT INTO employee_late_warning_logs (id, person_id, week_start, local_date, first_at, person_name, email, celula, weekly_count, message, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 3, ?, 'pending') ON CONFLICT(person_id, week_start) DO NOTHING`,
          args: [id, day.person_id, day.week_start, day.local_date, day.first_at, name, person.rows[0]?.google_email ?? null, cell.rows[0]?.celula ?? null, employeeWarningMessage(name)],
        })
        if (inserted.rowsAffected === 1) warningId = id
      }
    }
    await tx.commit()
    bumpWriteVersion()
    return warningId
  } catch (error) {
    await tx.rollback()
    throw error
  } finally {
    closeEmployeeTransaction(tx)
  }
}

export async function claimEmployeeWarning(id: string): Promise<EmployeeWarning | undefined> {
  const tx = await employeeWriteTransaction()
  try {
    const activation = await effectiveActivation(tx)
    const now = new Date().toISOString()
    if (!activation || now < activation) {
      await tx.commit()
      return undefined
    }
    const rows = await tx.execute({
      sql: `UPDATE employee_late_warning_logs SET status='sending', attempted_at=? WHERE id=? AND status='pending' AND first_at>=?
            AND (SELECT COUNT(*) FROM employee_login_days d WHERE d.person_id=employee_late_warning_logs.person_id
                 AND d.week_start=employee_late_warning_logs.week_start AND d.state='counted' AND d.first_at>=?)=3`,
      args: [now, id, activation, activation],
    })
    const warning = rows.rowsAffected === 1
      ? (await tx.execute({ sql: "SELECT * FROM employee_late_warning_logs WHERE id=?", args: [id] })).rows[0]
      : undefined
    await tx.commit()
    bumpWriteVersion()
    return warning as unknown as EmployeeWarning | undefined
  } catch (error) {
    await tx.rollback()
    throw error
  } finally { closeEmployeeTransaction(tx) }
}

export type WarningDelivery = { status: "sent" | "failed" | "uncertain"; error?: string; channel?: string; ts?: string }
export async function finishEmployeeWarning(id: string, outcome: WarningDelivery): Promise<void> {
  if (outcome.status === "sent" && (!outcome.channel || !outcome.ts)) throw new Error("Slack confirmation incomplete")
  const tx = await employeeWriteTransaction()
  try {
    await tx.execute({
      sql: "UPDATE employee_late_warning_logs SET status=?, error=?, channel=?, slack_ts=?, completed_at=? WHERE id=? AND status='sending'",
      args: [outcome.status, outcome.error ?? null, outcome.channel ?? null, outcome.ts ?? null, new Date().toISOString(), id],
    })
    await tx.commit()
    bumpWriteVersion()
  } catch (error) {
    await tx.rollback()
    throw error
  } finally { closeEmployeeTransaction(tx) }
}

export async function listEmployeeWarnings(filters: { desde: string; hasta: string; celula: string | null }): Promise<EmployeeWarning[]> {
  const rows = await query<EmployeeWarning>(`SELECT * FROM employee_late_warning_logs WHERE local_date>=? AND local_date<=? ${filters.celula ? "AND celula=?" : ""} ORDER BY first_at DESC, id DESC LIMIT 200`, [filters.desde, filters.hasta, ...(filters.celula ? [filters.celula] : [])])
  // A process crash after posting is ambiguous, not successful. Never auto-retry.
  return rows.map((row) => row.status === "sending" && row.attempted_at && Date.now() - new Date(row.attempted_at).getTime() > 5 * 60000
    ? { ...row, status: "uncertain", error: "Envío sin confirmación final; requiere revisión manual." }
    : row)
}
