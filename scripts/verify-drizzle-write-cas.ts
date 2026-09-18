/**
 * Concurrency probe for the Drizzle CAS/idempotency fixes (C1/C2/C3).
 *
 * Proves empirically (not by reading code):
 * - C1: two+ simultaneous board writers do not lose updates, and a stale
 *   revision CAS affects 0 rows while the legacy id-only UPDATE affects 1.
 * - C2: a skipped assignment triple is never counted as assigned, including
 *   under concurrent inserts of the same triple.
 * - C3: duplicate/concurrent idempotent notification inserts return exactly
 *   one 1 and the rest 0, leaving a single row.
 *
 * Far-future probe ids (2099), full cleanup at the end. Reads .env.local on
 * its own; only env var NAMES appear in output.
 */
import { readFileSync } from "node:fs";
import { and, eq, inArray } from "drizzle-orm";

function loadLocalEnv(): void {
  let raw: string;
  try {
    raw = readFileSync(".env.local", "utf8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const i = trimmed.indexOf("=");
    if (i === -1) continue;
    const key = trimmed.slice(0, i).trim();
    if (process.env[key] !== undefined) continue;
    process.env[key] = trimmed.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}

let checks = 0;
let failed = false;
function report(section: string, step: string, ok: boolean, detail = ""): void {
  checks += 1;
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} — [${section}] ${step}${detail ? `: ${detail}` : ""}`);
}

const U1 = "drz-cas-probe-user";
const P1 = "drz.cas.probe.person";
const BANK = "drz-cas-probe-bank";
const BOARD1 = "drz-cas-probe-board-1";
const BOARD2 = "drz-cas-probe-board-2";
const NOTIF_KEY1 = "drz-cas-probe-notif-1";
const NOTIF_KEY2 = "drz-cas-probe-notif-2";

/**
 * Safety guard: every delete/update in this probe is scoped by these exact
 * identifiers. Aborts (exit 2) BEFORE any write if one stops carrying the
 * unmistakable "drz" probe prefix.
 */
function assertProbeIdentifiers(): void {
  const ids = [U1, P1, BANK, BOARD1, BOARD2, NOTIF_KEY1, NOTIF_KEY2];
  const bad = ids.filter((id) => !id.startsWith("drz"));
  if (bad.length > 0) {
    console.error(`BLOCKED — safety guard: non-probe identifier(s): ${bad.join(", ")}. No write executed.`);
    process.exit(2);
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED — missing SUPABASE_DB_URL or DATABASE_URL in .env.local");
    process.exit(2);
  }
  assertProbeIdentifiers();
  const { getDrizzleDb, closeDrizzle } = await import("../lib/db/drizzle");
  const schema = await import("../lib/db/drizzle-schema");
  const board = await import("../lib/db/repos/weekend-board-drizzle");
  const assign = await import("../lib/db/repos/task-assignments-drizzle");
  const notifs = await import("../lib/db/repos/notifications-drizzle");
  const users = await import("../lib/db/repos/users-drizzle");
  const db = getDrizzleDb();

  try {
    // ---- shared probe parents ----
    await users
      .insertUserDrizzle({ id: U1, username: "drz-cas-probe-user", passwordHash: "x" })
      .catch(() => undefined);
    await db
      .insert(schema.people)
      .values({ id: P1, canonicalName: P1, displayName: "Drz Cas Probe", createdAt: new Date().toISOString() })
      .onConflictDoNothing();
    await db
      .insert(schema.taskBank)
      .values({
        id: BANK, title: "Drz Cas Probe", link: "https://example.com/cas", description: null,
        scope: "shared", createdBy: U1, createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(), position: 0,
      })
      .onConflictDoNothing();

    // ---------------- C1: board CAS ----------------
    const b1 = await board.getBoardStateDrizzle(BOARD1);
    report("C1", "board created at revision 0", b1.revision === 0 && b1.changed === false);

    // Two sequential writers must advance revision by exactly 2.
    const w1 = await board.applyBoardMutationDrizzle(
      (p) => ({ payload: { ...p, onDuty: [...p.onDuty, "seq-a"] }, changed: true }),
      BOARD1,
    );
    const w2 = await board.applyBoardMutationDrizzle(
      (p) => ({ payload: { ...p, onDuty: [...p.onDuty, "seq-b"] }, changed: true }),
      BOARD1,
    );
    report("C1", "sequential writers advance revision 1 then 2", w1.revision === 1 && w2.revision === 2);

    // Stale CAS vs legacy id-only UPDATE on a fresh board.
    await board.getBoardStateDrizzle(BOARD2);
    await board.applyBoardMutationDrizzle(
      (p) => ({ payload: { ...p, onDuty: [...p.onDuty, "first"] }, changed: true }),
      BOARD2,
    );
    const staleCas = await db
      .update(schema.weekendBoardState)
      .set({ revision: 2 })
      .where(and(eq(schema.weekendBoardState.id, BOARD2), eq(schema.weekendBoardState.revision, 0)))
      .returning({ revision: schema.weekendBoardState.revision });
    report("C1", "stale revision CAS affects 0 rows", staleCas.length === 0, `rows=${staleCas.length}`);
    const legacyUpdate = await db
      .update(schema.weekendBoardState)
      .set({ revision: 99 })
      .where(eq(schema.weekendBoardState.id, BOARD2))
      .returning({ revision: schema.weekendBoardState.revision });
    report(
      "C1",
      "legacy id-only UPDATE (no revision guard) affects 1 row (lost-update path)",
      legacyUpdate.length === 1,
      `rows=${legacyUpdate.length}`,
    );

    // Six simultaneous writers: CAS must preserve ALL of them, revision = 6.
    const tokens = ["t1", "t2", "t3", "t4", "t5", "t6"];
    const results = await Promise.all(
      tokens.map((token) =>
        board.applyBoardMutationDrizzle(
          (p) => ({
            payload: { ...p, onDuty: p.onDuty.includes(token) ? p.onDuty : [...p.onDuty, token] },
            changed: true,
          }),
          BOARD1,
        ),
      ),
    );
    const final = await board.getBoardStateDrizzle(BOARD1);
    const allPresent = tokens.every((t) => final.payload.onDuty.includes(t));
    const changedCount = results.filter((r) => r.changed).length;
    report("C1", "6 concurrent writers all present, no lost update", allPresent, `onDuty=${JSON.stringify(final.payload.onDuty)}`);
    report("C1", "final revision = 2 + 6 = 8", final.revision === 8, `revision=${final.revision}`);
    report("C1", "every concurrent writer reported changed", changedCount === tokens.length, `changed=${changedCount}`);

    // ---------------- C2: assignMany idempotent count ----------------
    const dup = await assign.assignManyDrizzle([
      { taskId: BANK, personId: P1, assignDate: "2099-11-01", assignedBy: U1, linkSnapshot: "l" },
      { taskId: BANK, personId: P1, assignDate: "2099-11-01", assignedBy: U1, linkSnapshot: "l" },
    ]);
    report("C2", "duplicate triples in one call: assigned=1 skipped=1", dup.assigned === 1 && dup.skipped === 1, JSON.stringify(dup));
    report(
      "C2",
      "skipped triple adds no byPerson entry (never notifies)",
      dup.byPerson[P1] === 1 && !Object.values(dup.byPerson).includes(0),
      JSON.stringify(dup.byPerson),
    );

    const concurrent = await Promise.all([
      assign.assignManyDrizzle([{ taskId: BANK, personId: P1, assignDate: "2099-11-02", assignedBy: U1, linkSnapshot: "l" }]),
      assign.assignManyDrizzle([{ taskId: BANK, personId: P1, assignDate: "2099-11-02", assignedBy: U1, linkSnapshot: "l" }]),
    ]);
    const totalAssigned = concurrent.reduce((n, r) => n + r.assigned, 0);
    const totalSkipped = concurrent.reduce((n, r) => n + r.skipped, 0);
    const rowsForD2 = await db
      .select({ id: schema.taskAssignments.id })
      .from(schema.taskAssignments)
      .where(
        and(
          eq(schema.taskAssignments.taskId, BANK),
          eq(schema.taskAssignments.personId, P1),
          eq(schema.taskAssignments.assignDate, "2099-11-02"),
        ),
      );
    report("C2", "concurrent same triple: exactly 1 assigned", totalAssigned === 1, `assigned=${totalAssigned} skipped=${totalSkipped}`);
    report("C2", "concurrent same triple: exactly 1 row persisted", rowsForD2.length === 1, `rows=${rowsForD2.length}`);

    // ---------------- C3: idempotent notification ----------------
    const n1 = await notifs.insertIdempotentDrizzle({
      recipientUserId: U1, recipientRole: null, type: "gap", severity: "info", metadata: {}, uniqueKey: NOTIF_KEY1,
    });
    const n2 = await notifs.insertIdempotentDrizzle({
      recipientUserId: U1, recipientRole: null, type: "gap", severity: "info", metadata: {}, uniqueKey: NOTIF_KEY1,
    });
    report("C3", "sequential idempotent insert returns 1 then 0", n1 === 1 && n2 === 0, `first=${n1} second=${n2}`);

    const burst = await Promise.all(
      Array.from({ length: 5 }, () =>
        notifs.insertIdempotentDrizzle({
          recipientUserId: U1, recipientRole: null, type: "gap", severity: "info", metadata: {}, uniqueKey: NOTIF_KEY2,
        }),
      ),
    );
    const wins = burst.filter((r) => r === 1).length;
    const notifRows = await db
      .select({ id: schema.notifications.id })
      .from(schema.notifications)
      .where(eq(schema.notifications.uniqueKey, NOTIF_KEY2));
    report("C3", "concurrent duplicate burst: exactly one 1", wins === 1, `results=${JSON.stringify(burst)}`);
    report("C3", "concurrent duplicate burst: single row", notifRows.length === 1, `rows=${notifRows.length}`);
  } catch (error) {
    console.error("WRITE-CAS PROBE threw —", error instanceof Error ? error.message : error);
    failed = true;
  } finally {
    // ---- cleanup ----
    await db.delete(schema.taskAssignments).where(eq(schema.taskAssignments.taskId, BANK)).catch(() => undefined);
    await db.delete(schema.taskBank).where(eq(schema.taskBank.id, BANK)).catch(() => undefined);
    await db.delete(schema.notifications).where(eq(schema.notifications.recipientUserId, U1)).catch(() => undefined);
    await db.delete(schema.weekendBoardState).where(inArray(schema.weekendBoardState.id, [BOARD1, BOARD2])).catch(() => undefined);
    await db.delete(schema.people).where(eq(schema.people.id, P1)).catch(() => undefined);
    await db.delete(schema.users).where(eq(schema.users.id, U1)).catch(() => undefined);
    await closeDrizzle();
  }

  console.log(`WRITE-CAS PROBE RESULT: ${failed ? "FAIL" : "PASS"} — checks=${checks}`);
  process.exit(failed ? 1 : 0);
}

main();
