/**
 * Attendance-justification repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/attendance-justifications.ts: one ACTIVE
 * row per (member, date, kind). Motive/type are immutable — voiding flips
 * `status` and re-justifying inserts a NEW row.
 *
 * EQUIVALENCE NOTES (explicit dialect decisions):
 * - LOOKUP KEY. Reads go by (member_id, date, kind) and NOT by user_id, exactly
 *   like libsql: the supervisor panel and the PM card resolve to the same
 *   member row, and `user_id` is audit only.
 * - CREATE IS ATOMIC. libsql voids then inserts with SQLite's serialized
 *   writer, so two concurrent justifications cannot both stay active. Postgres
 *   at READ COMMITTED would let both void (locking nothing) and both insert.
 *   The create therefore runs in ONE transaction with a transaction-scoped
 *   advisory lock over (member, date, kind), so the second writer waits and
 *   sees the first one's row.
 * - AFFECTED ROWS. libsql reads `rowsAffected`; here conditional UPDATEs use
 *   `.returning()` and a non-empty result means "one row changed".
 */
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { attendanceJustifications } from "../drizzle-schema";
import type {
  AttendanceJustification,
  AttendanceJustificationKind,
  AttendanceJustificationType,
} from "@/lib/domain/attendance";

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/**
 * Lock-key namespace for the per-(member, day, kind) create. Its own seed keeps
 * this family disjoint from the other advisory-lock domains (vacations 8101,
 * supervisor-vacations 8202, ingest-jobs 8301, employee-warnings 8401,
 * sheet-day-time 8501, gap-excess-buckets 8601).
 */
const ATTENDANCE_JUSTIFICATION_LOCK_SEED = 8701;

function toJustification(row: typeof attendanceJustifications.$inferSelect): AttendanceJustification {
  return {
    id: row.id,
    memberId: row.memberId,
    date: row.date,
    kind: row.kind as AttendanceJustificationKind,
    type: row.justificationType as AttendanceJustificationType | null,
    motive: row.motive,
    authorUserId: row.authorUserId,
    createdAt: row.createdAt,
  };
}

/** Serializes creates of ONE (member, day, kind). Transaction-scoped. */
async function lockJustificationScope(
  tx: DrizzleTx,
  memberId: string,
  date: string,
  kind: AttendanceJustificationKind,
): Promise<void> {
  const key = `attendance-justification:${memberId}:${date}:${kind}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${ATTENDANCE_JUSTIFICATION_LOCK_SEED}))`,
  );
}

/**
 * Active justifications of a member set on one date and kind, indexed by
 * memberId. One IN for the whole set (no N+1); empty input → empty Map.
 */
export async function listActiveJustificationsByMembersDrizzle(
  memberIds: string[],
  date: string,
  kind: AttendanceJustificationKind = "absence",
): Promise<Map<string, AttendanceJustification>> {
  const result = new Map<string, AttendanceJustification>();
  const unique = [...new Set(memberIds.filter(Boolean))];
  if (unique.length === 0) return result;
  const rows = await getDrizzleDb()
    .select()
    .from(attendanceJustifications)
    .where(
      and(
        inArray(attendanceJustifications.memberId, unique),
        eq(attendanceJustifications.date, date),
        eq(attendanceJustifications.kind, kind),
        eq(attendanceJustifications.status, "active"),
      ),
    );
  for (const row of rows) {
    // If more than one were active (must not happen), the first wins - same
    // rule as libsql.
    if (!result.has(row.memberId)) result.set(row.memberId, toJustification(row));
  }
  return result;
}

/** Active justification of one member on one date and kind (or undefined). */
export async function getActiveJustificationDrizzle(
  memberId: string,
  date: string,
  kind: AttendanceJustificationKind = "absence",
): Promise<AttendanceJustification | undefined> {
  const rows = await getDrizzleDb()
    .select()
    .from(attendanceJustifications)
    .where(
      and(
        eq(attendanceJustifications.memberId, memberId),
        eq(attendanceJustifications.date, date),
        eq(attendanceJustifications.kind, kind),
        eq(attendanceJustifications.status, "active"),
      ),
    )
    .orderBy(desc(attendanceJustifications.createdAt))
    .limit(1);
  return rows[0] ? toJustification(rows[0]) : undefined;
}

/**
 * Active justifications for a set (members × dates) and kind, in ONE query.
 * Map key: `${memberId}\u0000${date}` — same contract as the libsql twin.
 */
export async function listActiveJustificationsByMembersAndDatesDrizzle(
  memberIds: string[],
  dates: string[],
  kind: AttendanceJustificationKind = "absence",
): Promise<Map<string, AttendanceJustification>> {
  const result = new Map<string, AttendanceJustification>();
  const members = [...new Set(memberIds.filter(Boolean))];
  const days = [...new Set(dates.filter(Boolean))];
  if (members.length === 0 || days.length === 0) return result;
  const rows = await getDrizzleDb()
    .select()
    .from(attendanceJustifications)
    .where(
      and(
        inArray(attendanceJustifications.memberId, members),
        inArray(attendanceJustifications.date, days),
        eq(attendanceJustifications.kind, kind),
        eq(attendanceJustifications.status, "active"),
      ),
    );
  for (const row of rows) {
    const key = `${row.memberId}\u0000${row.date}`;
    if (!result.has(key)) result.set(key, toJustification(row));
  }
  return result;
}

export type NewAttendanceJustification = {
  userId: string;
  memberId: string;
  date: string;
  kind: AttendanceJustificationKind;
  /** NULL on `late` (free text only); a predefined time-off type on absence. */
  type: AttendanceJustificationType | null;
  motive: string;
  authorUserId: string;
};

/**
 * Creates a justification, voiding any previous ACTIVE one for the same
 * (member, date, kind): two actives never coexist. Returns the new row.
 */
export async function createAttendanceJustificationDrizzle(
  input: NewAttendanceJustification,
): Promise<AttendanceJustification> {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    await lockJustificationScope(tx, input.memberId, input.date, input.kind);
    await tx
      .update(attendanceJustifications)
      .set({ status: "voided", voidedAt: createdAt })
      .where(
        and(
          eq(attendanceJustifications.memberId, input.memberId),
          eq(attendanceJustifications.date, input.date),
          eq(attendanceJustifications.kind, input.kind),
          eq(attendanceJustifications.status, "active"),
        ),
      );
    await tx.insert(attendanceJustifications).values({
      id,
      userId: input.userId,
      memberId: input.memberId,
      date: input.date,
      kind: input.kind,
      justificationType: input.type,
      motive: input.motive,
      authorUserId: input.authorUserId,
      status: "active",
      createdAt,
    });
  });
  return {
    id,
    memberId: input.memberId,
    date: input.date,
    kind: input.kind,
    type: input.type,
    motive: input.motive,
    authorUserId: input.authorUserId,
    createdAt,
  };
}

/**
 * Voids the active justification of a (member, date, kind). True when it voided
 * something. Advisory lock of the same scope so it never interleaves with a
 * create of the same key.
 */
export async function voidAttendanceJustificationDrizzle(
  memberId: string,
  date: string,
  kind: AttendanceJustificationKind = "absence",
): Promise<boolean> {
  const voidedAt = new Date().toISOString();
  const db = getDrizzleDb();
  return db.transaction(async (tx) => {
    await lockJustificationScope(tx, memberId, date, kind);
    const rows = await tx
      .update(attendanceJustifications)
      .set({ status: "voided", voidedAt })
      .where(
        and(
          eq(attendanceJustifications.memberId, memberId),
          eq(attendanceJustifications.date, date),
          eq(attendanceJustifications.kind, kind),
          eq(attendanceJustifications.status, "active"),
        ),
      )
      .returning({ id: attendanceJustifications.id });
    return rows.length > 0;
  });
}
