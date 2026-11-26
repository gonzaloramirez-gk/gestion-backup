/**
 * Employee late warnings repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/employee-late-warnings.ts: the raw
 * first-login signal (employee_login_days), the once-per-week warning log
 * (employee_late_warning_logs) and the rollout activation KV
 * (employee_warning_meta). The libsql functions stay the live path — nothing
 * here is called by production code except through the *-switch facade.
 *
 * EQUIVALENCE NOTES (explicit dialect decisions):
 * - TRANSACTIONS. The libsql repo serializes native handles locally
 *   (writeTail) and relies on the DB for cross-instance safety. Postgres has no
 *   equivalent local-handle need, so every write runs inside
 *   `db.transaction(...)`, which is the actual atomic unit the original CAS
 *   depends on.
 * - CONCURRENCY. A row-level CAS cannot protect an AGGREGATE, and libsql's
 *   single writer hid that: `finalizeEmployeeArrival` marks the day then COUNTs
 *   the week, so two concurrent finalizations of the same week each see 2 and
 *   neither creates the third-day warning. That path takes a transaction-scoped
 *   advisory lock on (person, week) — see WARNING_SCOPE_LOCK_SEED. The libsql
 *   path already serializes and is untouched.
 * - AFFECTED ROWS. libsql reads `rowsAffected`; Drizzle/Postgres has no such
 *   counter, so conditional UPDATEs use `.returning()` and treat a non-empty
 *   result as "one row changed" (the CAS success test).
 * - TIMESTAMPS. Postgres echoes `timestamptz` as `YYYY-MM-DD HH:mm:ss+00`; the
 *   mappers run `normalizeRowTimestamps` so callers see the same ISO string as
 *   libsql. The one place the original compares `first_at < activation` as TEXT
 *   is done here with `Date.parse` numbers, because the two engines' raw string
 *   shapes are not lexicographically comparable across the boundary.
 */
import { randomUUID } from "node:crypto";

import { and, asc, count, desc, eq, gte, lt, lte, ne, sql } from "drizzle-orm";

import { EMPLOYEE_WARNING_START, arrivalPolicy, employeeWarningMessage } from "@/lib/domain/employee-late-warning";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import {
  employeeLateWarningLogs,
  employeeLoginDays,
  employeeWarningMeta,
  loginLogs,
  members,
  people,
  users,
} from "../drizzle-schema";
import type { EmployeeArrival, EmployeeWarning, WarningDelivery } from "./employee-late-warnings";
import { normalizeRowTimestamps } from "./normalize-row";

export type { EmployeeArrival, EmployeeWarning, WarningDelivery } from "./employee-late-warnings";

type LoginDayDbRow = typeof employeeLoginDays.$inferSelect;
type WarningDbRow = typeof employeeLateWarningLogs.$inferSelect;
type Tx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/**
 * Lock-key namespace for the once-per-week warning aggregate. Its own seed keeps
 * this family disjoint from the other advisory-lock domains (vacations 8101,
 * supervisor-vacations 8202, ingest-jobs 8301). A `hashtextextended` collision
 * between two scopes or two seeds would only make two writers serialize against
 * each other — it can never let both in, so the worst case is contention, never
 * a lost warning.
 */
const WARNING_SCOPE_LOCK_SEED = 8401;

/**
 * Serializes the week's finalize decision for one (person, week).
 *
 * WHY: under libsql/SQLite writes are serialized by the engine, so the
 * read-modify-write "mark this day, COUNT the week, create the third-day
 * warning" is indivisible for free. Under Postgres at READ COMMITTED it is not:
 * with one day already counted, two concurrent finalizations of the week's two
 * remaining days each COUNT 2, neither creates the warning, and both commit —
 * three counted days with no alert. The row-level CAS protects a single row and
 * cannot see the aggregate; only a lock over the aggregate's scope can. The lock
 * is transaction-scoped: COMMIT/ROLLBACK releases it, so a crashed finalize
 * never blocks the week.
 */
async function lockWarningWeek(tx: Tx, personId: string, weekStart: string): Promise<void> {
  // JSON.stringify keeps the two variable-length fields unambiguous: no person
  // id or date can concatenate into another pair's string, so the same week
  // always maps to the same key.
  const key = `employee-warning:${JSON.stringify([personId, weekStart])}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${WARNING_SCOPE_LOCK_SEED}))`,
  );
}

function toArrival(row: LoginDayDbRow): EmployeeArrival {
  return normalizeRowTimestamps({
    person_id: row.personId,
    local_date: row.localDate,
    week_start: row.weekStart,
    first_at: row.firstAt,
    login_log_id: row.loginLogId,
    state: row.state as EmployeeArrival["state"],
    reason: row.reason,
  });
}

function toWarning(row: WarningDbRow): EmployeeWarning {
  return normalizeRowTimestamps({
    id: row.id,
    person_id: row.personId,
    week_start: row.weekStart,
    local_date: row.localDate,
    first_at: row.firstAt,
    person_name: row.personName,
    email: row.email,
    celula: row.celula,
    weekly_count: Number(row.weeklyCount),
    message: row.message,
    status: row.status as EmployeeWarning["status"],
    error: row.error,
    channel: row.channel,
    slack_ts: row.slackTs,
    attempted_at: row.attemptedAt,
    completed_at: row.completedAt,
  });
}

/**
 * Effective activation floor: the stored `activated_at` meta, never earlier
 * than EMPLOYEE_WARNING_START. Same parse/`Math.max` rule as the libsql
 * original; a missing or unparseable value yields null (feature off).
 */
async function effectiveActivationDrizzle(tx: Tx): Promise<string | null> {
  const rows = await tx
    .select({ value: employeeWarningMeta.value })
    .from(employeeWarningMeta)
    .where(eq(employeeWarningMeta.key, "activated_at"));
  const raw = rows[0]?.value;
  const timestamp = raw == null ? NaN : Date.parse(raw);
  if (!Number.isFinite(timestamp)) return null;
  return new Date(Math.max(timestamp, Date.parse(EMPLOYEE_WARNING_START))).toISOString();
}

/**
 * Captures the arrival day for a login, INSIDE the same transaction as the
 * login insert (mirror of libsql `captureEmployeeArrival`).
 *
 * Parity notes:
 * - The activation floor is read in-transaction; a missing/inactive floor or a
 *   login before it returns WITHOUT capturing (the login still commits).
 * - The FIRST login of the ART day wins: any earlier login in the
 *   [date 03:00Z, next 03:00Z) window (excluding the current log) makes the new
 *   row `excluded`/`earlier-login` with that earlier timestamp; otherwise the
 *   row starts `pending` with the current `at`.
 * - `ON CONFLICT(person_id, local_date) DO NOTHING` keeps the day idempotent.
 * - No advisory lock: this is a single-row upsert, not the week aggregate that
 *   `finalizeEmployeeArrivalDrizzle` serializes with WARNING_SCOPE_LOCK_SEED.
 */
export async function captureEmployeeArrivalDrizzle(
  tx: Tx,
  input: { personId: string; logId: string; at: string },
): Promise<void> {
  const policy = arrivalPolicy(input.at);
  const activation = await effectiveActivationDrizzle(tx);
  if (!activation || new Date(input.at).toISOString() < activation) return;
  const nextDate = new Date(`${policy.date}T00:00:00.000Z`);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const previous = await tx
    .select({ loggedInAt: loginLogs.loggedInAt })
    .from(loginLogs)
    .where(
      and(
        eq(loginLogs.personId, input.personId),
        ne(loginLogs.id, input.logId),
        gte(loginLogs.loggedInAt, `${policy.date}T03:00:00.000Z`),
        lt(loginLogs.loggedInAt, `${nextDate.toISOString().slice(0, 10)}T03:00:00.000Z`),
      ),
    )
    .orderBy(asc(loginLogs.loggedInAt), asc(loginLogs.id))
    .limit(1);
  const earlier = previous[0];
  await tx
    .insert(employeeLoginDays)
    .values({
      personId: input.personId,
      localDate: policy.date,
      weekStart: policy.weekStart,
      firstAt: earlier ? earlier.loggedInAt : input.at,
      loginLogId: input.logId,
      state: earlier ? "excluded" : "pending",
      reason: earlier ? "earlier-login" : null,
    })
    .onConflictDoNothing({ target: [employeeLoginDays.personId, employeeLoginDays.localDate] });
}

/** One first-login day for a login log id, or undefined. */
export async function getEmployeeArrivalDrizzle(logId: string): Promise<EmployeeArrival | undefined> {
  const rows = await getDrizzleDb()
    .select()
    .from(employeeLoginDays)
    .where(eq(employeeLoginDays.loginLogId, logId))
    .limit(1);
  return rows[0] ? toArrival(rows[0]) : undefined;
}

/** Counted days of a pending warning, ordered by local date (same join as libsql). */
export async function employeeWarningDaysDrizzle(id: string): Promise<EmployeeArrival[]> {
  const rows = await getDrizzleDb()
    .select({ day: employeeLoginDays })
    .from(employeeLoginDays)
    .innerJoin(
      employeeLateWarningLogs,
      and(
        eq(employeeLoginDays.personId, employeeLateWarningLogs.personId),
        eq(employeeLoginDays.weekStart, employeeLateWarningLogs.weekStart),
      ),
    )
    .where(
      and(
        eq(employeeLateWarningLogs.id, id),
        eq(employeeLateWarningLogs.status, "pending"),
        eq(employeeLoginDays.state, "counted"),
      ),
    )
    .orderBy(asc(employeeLoginDays.localDate));
  return rows.map((row) => toArrival(row.day));
}

/** Marks a pending warning as failed (eligibility could not be established). */
export async function blockEmployeeWarningDrizzle(id: string, error: string): Promise<void> {
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    await tx
      .update(employeeLateWarningLogs)
      .set({ status: "failed", error, completedAt: new Date().toISOString() })
      .where(and(eq(employeeLateWarningLogs.id, id), eq(employeeLateWarningLogs.status, "pending")));
  });
}

/**
 * Finalizes an arrival day and, at the third counted late day, creates the
 * once-per-week warning. Eligibility is computed before the transaction; the
 * finalization is CAS: the UPDATE's `state='pending'` guard both changes and
 * reports the winner atomically. `onConflictDoNothing` on (person, week) keeps
 * the creation idempotent, and the insert's returning row count is the CAS
 * signal, exactly like libsql's `rowsAffected`.
 */
export async function finalizeEmployeeArrivalDrizzle(
  logId: string,
  reason: string | null,
  failed = false,
): Promise<string | null> {
  const db = getDrizzleDb();
  return db.transaction(async (tx) => {
    const activation = await effectiveActivationDrizzle(tx);
    const existingRows = await tx
      .select()
      .from(employeeLoginDays)
      .where(eq(employeeLoginDays.loginLogId, logId))
      .limit(1);
    const existing = existingRows[0];
    const existingAt = existing ? Date.parse(toArrival(existing).first_at) : NaN;
    if (!activation || (existing && existingAt < Date.parse(activation))) {
      await tx
        .update(employeeLoginDays)
        .set({ state: "excluded", reason: "before-activation" })
        .where(and(eq(employeeLoginDays.loginLogId, logId), eq(employeeLoginDays.state, "pending")));
      return null;
    }
    // Serialize the week BEFORE the CAS update: the COUNT below must observe
    // every other day of this week that commits while we wait here. The key is
    // read from `existing` (not from the CAS result) because the lock has to be
    // held across the UPDATE + COUNT pair, and person_id/week_start are
    // immutable on this row.
    if (existing) await lockWarningWeek(tx, existing.personId, existing.weekStart);
    const nextState = failed ? "error" : reason ? "excluded" : "counted";
    const changed = await tx
      .update(employeeLoginDays)
      .set({ state: nextState, reason })
      .where(and(eq(employeeLoginDays.loginLogId, logId), eq(employeeLoginDays.state, "pending")))
      .returning();
    const day = changed.length === 1 ? toArrival(changed[0]!) : undefined;
    let warningId: string | null = null;
    if (day && !reason && !failed) {
      const counted = await tx
        .select({ n: count() })
        .from(employeeLoginDays)
        .where(
          and(
            eq(employeeLoginDays.personId, day.person_id),
            eq(employeeLoginDays.weekStart, day.week_start),
            eq(employeeLoginDays.state, "counted"),
            gte(employeeLoginDays.firstAt, activation),
          ),
        );
      if (Number(counted[0]?.n ?? 0) === 3) {
        const person = await tx
          .select({
            displayName: sql<string | null>`coalesce(${profiles.fullName}, ${people.displayName})`,
            googleEmail: sql<string | null>`coalesce(${profiles.email}, ${people.googleEmail})`,
          })
          .from(people)
          .leftJoin(profiles, eq(people.profileId, profiles.id))
          .where(eq(people.id, day.person_id))
          .limit(1);
        const name = person[0]?.displayName ?? day.person_id;
        const cell = await tx
          .select({ celula: users.celula })
          .from(members)
          .innerJoin(users, eq(users.id, members.userId))
          .where(and(eq(members.personId, day.person_id), eq(members.status, "active")))
          .orderBy(asc(members.id))
          .limit(1);
        const id = randomUUID();
        const inserted = await tx
          .insert(employeeLateWarningLogs)
          .values({
            id,
            personId: day.person_id,
            weekStart: day.week_start,
            localDate: day.local_date,
            firstAt: day.first_at,
            personName: name,
            email: person[0]?.googleEmail ?? null,
            celula: cell[0]?.celula ?? null,
            weeklyCount: 3,
            message: employeeWarningMessage(name),
            status: "pending",
          })
          .onConflictDoNothing({
            target: [employeeLateWarningLogs.personId, employeeLateWarningLogs.weekStart],
          })
          .returning({ id: employeeLateWarningLogs.id });
        if (inserted.length === 1) warningId = id;
      }
    }
    return warningId;
  });
}

/**
 * Claims a pending warning for delivery: moves it to `sending` only when the
 * activation window is open AND the person still has exactly three counted days
 * at/after activation. The correlated count lives INSIDE the UPDATE's WHERE so
 * the claim is a single atomic compare-and-set (a pre-check would be TOCTOU).
 */
export async function claimEmployeeWarningDrizzle(id: string): Promise<EmployeeWarning | undefined> {
  const db = getDrizzleDb();
  return db.transaction(async (tx) => {
    const activation = await effectiveActivationDrizzle(tx);
    const now = new Date().toISOString();
    if (!activation || now < activation) return undefined;
    const rows = await tx
      .update(employeeLateWarningLogs)
      .set({ status: "sending", attemptedAt: now })
      .where(
        and(
          eq(employeeLateWarningLogs.id, id),
          eq(employeeLateWarningLogs.status, "pending"),
          gte(employeeLateWarningLogs.firstAt, activation),
          sql`(SELECT COUNT(*) FROM ${employeeLoginDays} d
               WHERE d.person_id = ${employeeLateWarningLogs.personId}
                 AND d.week_start = ${employeeLateWarningLogs.weekStart}
                 AND d.state = 'counted' AND d.first_at >= ${activation}) = 3`,
        ),
      )
      .returning();
    return rows[0] ? toWarning(rows[0]) : undefined;
  });
}

/** Records the settled delivery outcome of a claimed (`sending`) warning. */
export async function finishEmployeeWarningDrizzle(id: string, outcome: WarningDelivery): Promise<void> {
  if (outcome.status === "sent" && (!outcome.channel || !outcome.ts)) {
    throw new Error("Slack confirmation incomplete");
  }
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    await tx
      .update(employeeLateWarningLogs)
      .set({
        status: outcome.status,
        error: outcome.error ?? null,
        channel: outcome.channel ?? null,
        slackTs: outcome.ts ?? null,
        completedAt: new Date().toISOString(),
      })
      .where(and(eq(employeeLateWarningLogs.id, id), eq(employeeLateWarningLogs.status, "sending")));
  });
}

/**
 * Warning log list for a closed date range, optional cell filter, newest first.
 * A `sending` row older than five minutes is surfaced as `uncertain` — a crash
 * after posting is ambiguous, never auto-retried (same rule as libsql).
 */
export async function listEmployeeWarningsDrizzle(filters: {
  desde: string;
  hasta: string;
  celula: string | null;
}): Promise<EmployeeWarning[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(employeeLateWarningLogs)
    .where(
      and(
        gte(employeeLateWarningLogs.localDate, filters.desde),
        lte(employeeLateWarningLogs.localDate, filters.hasta),
        filters.celula ? eq(employeeLateWarningLogs.celula, filters.celula) : undefined,
      ),
    )
    .orderBy(desc(employeeLateWarningLogs.firstAt), desc(employeeLateWarningLogs.id))
    .limit(200);
  return rows.map(toWarning).map((row) =>
    row.status === "sending" && row.attempted_at && Date.now() - new Date(row.attempted_at).getTime() > 5 * 60000
      ? { ...row, status: "uncertain", error: "Envío sin confirmación final; requiere revisión manual." }
      : row,
  );
}

/**
 * Excludes a day from the weekly late-day count because the absence was
 * justified. Same CAS as libsql: only a day still `counted` flips, and the
 * return value is the number of rows that changed.
 */
export async function excludeEmployeeLateDayForJustificationDrizzle(
  personId: string,
  localDate: string,
): Promise<number> {
  const rows = await getDrizzleDb()
    .update(employeeLoginDays)
    .set({ state: "excluded", reason: "justified-late" })
    .where(
      and(
        eq(employeeLoginDays.personId, personId),
        eq(employeeLoginDays.localDate, localDate),
        eq(employeeLoginDays.state, "counted"),
      ),
    )
    .returning({ personId: employeeLoginDays.personId });
  return rows.length;
}

/**
 * Reverts the justification exclusion when it is voided: the day counts again.
 * Same CAS as libsql, including the `reason='justified-late'` guard so a manual
 * exclusion is never undone by voiding a justification.
 */
export async function restoreEmployeeLateDayForJustificationDrizzle(
  personId: string,
  localDate: string,
): Promise<number> {
  const rows = await getDrizzleDb()
    .update(employeeLoginDays)
    .set({ state: "counted", reason: null })
    .where(
      and(
        eq(employeeLoginDays.personId, personId),
        eq(employeeLoginDays.localDate, localDate),
        eq(employeeLoginDays.state, "excluded"),
        eq(employeeLoginDays.reason, "justified-late"),
      ),
    )
    .returning({ personId: employeeLoginDays.personId });
  return rows.length;
}
