/**
 * Drizzle verification for ALL parallel repos (lib/db/repos/*-drizzle.ts)
 * against TEST Supabase.
 *
 * Far-future probe rows (ids prefixed drz-probe-, dates in 2099), sectioned
 * per repo with PASS/FAIL per check, full cleanup sweep at the end (FK-
 * reverse order) so no test residue stays behind. A section failure never
 * aborts the rest — the exit code aggregates.
 *
 * Reads .env.local on its own; only env var NAMES appear in output.
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED (connectivity/schema).
 */
import { readFileSync } from "node:fs";
import {
  and,
  count,
  eq,
  gt,
  gte,
  inArray,
  lt,
  lte,
  ne,
  notInArray,
  notLike,
  or,
} from "drizzle-orm";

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
    process.env[key] = trimmed
      .slice(i + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
}

let failed = false;
let checks = 0;

function report(section: string, step: string, ok: boolean, detail = ""): void {
  checks += 1;
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} — [${section}] ${step}${detail ? `: ${detail}` : ""}`);
}

async function section(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    report(name, "section threw", false, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Safety guard for global-scope destructive operations. Aborts the whole run
 * (exit 2) WITHOUT executing the delete when the predicate would touch rows
 * that are not probe rows (id prefix "drz"). Every caller computes the count
 * with the exact same criteria the repo function uses.
 */
function abortUnsafe(reason: string): never {
  console.error(
    `BLOCKED — safety guard tripped: ${reason}. Aborting with NO delete executed (exit 2).`,
  );
  process.exit(2);
}

/** Static preflight: every probe identifier must be unmistakably probe-prefixed. */
function assertProbeIdentifiers(ids: string[]): void {
  const bad = ids.filter((id) => !id.startsWith("drz"));
  if (bad.length > 0) abortUnsafe(`probe identifiers without "drz" prefix: ${bad.join(", ")}`);
}

// Probe identities (far-future, never colliding with real rows).
// People ids are the NORMALIZED form (normalizePersonName: lower + dots),
// so the member auto-match links to these exact rows.
const U1 = "drz-probe-user-1";
const U2 = "drz-probe-user-2";
const P1 = "drz.probe.one";
const P2 = "drz.probe.two";
const M1 = "drz-probe-member-1";
const M2 = "drz-probe-member-2";
const T1 = "drz-probe-task-1";
// Dedicated probe rows for the global-scope delete semantics.
const PF_OUT_BEFORE = "drz-pf-out-before";
const PF_OUT_AFTER = "drz-pf-out-after";
const PF_IN_WINDOW = "drz-pf-in-window";
const PF_KEEP = "drz-pf-keep";
const PF_DROP = "drz-pf-drop";
const WP_KEEP = "drz-probe-poll-keep";
const WP_DROP_A = "drz-probe-poll-drop-a";
const WP_DROP_B = "drz-probe-poll-drop-b";
const WP_RXN_A = "drz-probe-rxn-a";

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED — missing SUPABASE_DB_URL or DATABASE_URL in .env.local");
    process.exit(2);
  }
  const { getDrizzleDb, closeDrizzle } = await import("../lib/db/drizzle");
  const schema = await import("../lib/db/drizzle-schema");
  const db = getDrizzleDb();

  try {
    // ---- safety preflight (before ANY write) ----
    assertProbeIdentifiers([
      U1, U2, P1, P2, M1, M2, T1,
      PF_OUT_BEFORE, PF_OUT_AFTER, PF_IN_WINDOW, PF_KEEP, PF_DROP,
      WP_KEEP, WP_DROP_A, WP_DROP_B, WP_RXN_A,
    ]);

    // ---- shared probe parents (users/people) ----
    const users = await import("../lib/db/repos/users-drizzle");
    await users.insertUserDrizzle({ id: U1, username: "drz-probe-user-1", passwordHash: "x" }).catch(() => undefined);
    await users.insertUserDrizzle({ id: U2, username: "drz-probe-user-2", passwordHash: "x" }).catch(() => undefined);
    await users.updateCelulaDrizzle(U1, "DRZ-CELULA");
    const now = new Date().toISOString();
    await db.insert(schema.people).values({ id: P1, canonicalName: P1, displayName: "Drz Probe One", createdAt: now }).onConflictDoNothing();
    await db.insert(schema.people).values({ id: P2, canonicalName: P2, displayName: "Drz Probe Two", createdAt: now }).onConflictDoNothing();

    await section("users", async () => {
      const got = await users.getUserByIdDrizzle(U1);
      report("users", "insert+get", got?.username === "drz-probe-user-1");
      report("users", "update celula", (await users.updateCelulaDrizzle(U1, "DRZ-CELULA")) === true);
      const byCelula = await users.listSupervisorsByCelulaDrizzle("DRZ-CELULA");
      report("users", "by celula finds probe", byCelula.some((u) => u.id === U1));
      const pm = await users.listSupervisorsForPmDrizzle();
      report("users", "pm overview includes probe", pm.some((s) => s.id === U1));
      const byRole = await users.listUsersByRoleDrizzle("supervisor");
      report("users", "by role includes probe", byRole.some((u) => u.id === U1));
      const preloaded = await users.listGuardiasPreloadedUsersDrizzle();
      report("users", "preloaded includes probe", preloaded.some((u) => u.id === U1));
      report("users", "update slack email", (await users.updateSlackEmailDrizzle(U1, "drz@example.com")) === true);
      report("users", "update password", (await users.updatePasswordDrizzle(U1, "y")) === true);
      const byUsername = await users.getUserByUsernameDrizzle("drz-probe-user-1");
      report("users", "by username", byUsername?.id === U1);
    });

    await section("people", async () => {
      const people = await import("../lib/db/repos/people-drizzle");
      const byCanonical = await people.getPersonByCanonicalDrizzle(P1);
      report("people", "by canonical", byCanonical?.displayName === "Drz Probe One");
      await people.setPersonEmailDrizzle(P1, "drz.probe.one@example.com");
      const byEmail = await people.getPersonByEmailDrizzle("DRZ.PROBE.ONE@EXAMPLE.COM");
      report("people", "by email LOWER()", byEmail?.id === P1);
      const byId = await people.getPersonByIdDrizzle(P1);
      report("people", "by id", byId?.id === P1);
      const batch = await people.getPersonsByIdsDrizzle([P1, P2]);
      report("people", "batch by ids", batch.length === 2);
      const all = await people.listPeopleDrizzle();
      report("people", "list includes probes", all.some((p) => p.id === P1));
      await people.upsertGoogleClaimsDrizzle(P1, {
        sub: "drz-sub-1", email: "drz.probe.one@example.com", emailVerified: true,
        givenName: "Drz", familyName: "One", picture: null, hd: null, locale: "es",
      });
      const claimed = await people.getPersonByIdDrizzle(P1);
      report("people", "google claims", claimed?.googleSub === "drz-sub-1");
      await people.setGoogleRefreshTokenDrizzle(P1, "drz-refresh-token");
      report("people", "refresh token roundtrip", (await people.getGoogleRefreshTokenDrizzle(P1)) === "drz-refresh-token");
      await people.setGoogleRefreshTokenDrizzle(P1, null);
      report("people", "refresh token clear", (await people.getGoogleRefreshTokenDrizzle(P1)) === null);
    });

    await section("members", async () => {
      const members = await import("../lib/db/repos/members-drizzle");
      const peopleMod = await import("../lib/db/repos/people-drizzle");
      const m1 = await members.insertMemberDrizzle(U1, {
        name: "Drz Probe One", role: "r", status: "active", joinedAt: "2099-01-01",
      });
      report("members", "insert autolinks person", m1.personId === P1, `personId=${m1.personId}`);
      // D1: date-only joined_at must round-trip as YYYY-MM-DD (UTC date),
      // never shift to the previous day under ART.
      report("members", "joinedAt keeps date-only day", m1.joinedAt === "2099-01-01", `joinedAt=${m1.joinedAt}`);
      // Align ids with the M1/M2 constants used everywhere else.
      await db.update(schema.members).set({ id: M1 }).where(eq(schema.members.id, m1.id));
      const m2 = await members.insertMemberDrizzle(U2, {
        name: "Drz Probe Two", role: "r", status: "active", joinedAt: "2099-01-01",
      });
      await db.update(schema.members).set({ id: M2 }).where(eq(schema.members.id, m2.id));
      const list = await members.listMembersDrizzle(U1);
      report("members", "list tenant", list.some((m) => m.id === M1));
      const found = await members.searchMembersDrizzle(U1, "Probe One");
      report("members", "LIKE search", found.some((m) => m.id === M1));
      const global = await members.listMembersGlobalWithPersonDrizzle();
      report("members", "global view", global.some((m) => m.id === M1));
      const inCelula = await members.getMemberByPersonInCelulaDrizzle(P1, U1);
      report("members", "by person in celula", inCelula?.id === M1);
      const byId = await members.getMemberByIdDrizzle(U1, M1);
      report("members", "get by id", byId?.id === M1 && byId.personId === P1);
      const globalOne = await members.getMemberByPersonGlobalDrizzle(P1);
      report("members", "global auto-match single", globalOne?.id === M1);
      const byCelula = await peopleMod.listPersonsByCelulaDrizzle("DRZ-CELULA");
      report("members", "people by celula (GROUP BY + lower order)", byCelula.some((p) => p.personId === P1), JSON.stringify(byCelula));
      const reclustered = await members.reclusterCelulaDrizzle(U1);
      report("members", "recluster links by name", reclustered.linked >= 0 && reclustered.duplicates >= 0, JSON.stringify(reclustered));
      // C1 regression: `SELECT DISTINCT celula ... ORDER BY lower(celula)` is
      // rejected by Postgres with 42P10 when the ORDER BY expression is not in
      // the select list. The fix orders in JS; this check fails loudly if the
      // SQL ORDER BY ever comes back. Runs here because it needs the active
      // probe member just inserted under U1 (celula "DRZ-CELULA", set above).
      const celulas = await peopleMod.listCelulasDrizzle();
      report("members", "listCelulas survives DISTINCT (C1 class)", celulas.includes("DRZ-CELULA"), JSON.stringify(celulas));
      report(
        "members",
        "listCelulas is NOCASE sorted",
        celulas.every((c, i) => i === 0 || celulas[i - 1].toLowerCase() <= c.toLowerCase()),
        JSON.stringify(celulas),
      );
      const batch = await members.listMembersByPersonIdsDrizzle([P1, P2]);
      report("members", "batch by person ids", batch.length >= 2);
      const updated = await members.updateMemberDrizzle(U1, M1, {
        name: "Drz Probe One", role: "r2", status: "active", joinedAt: "2099-01-01",
      });
      report("members", "update", updated?.role === "r2");
    });

    await section("sequence", async () => {
      const { nextSequenceDrizzle } = await import("../lib/db/repos/sequence-drizzle");
      const n = await nextSequenceDrizzle("tracking_records");
      report("sequence", "next >= 1", n >= 1, `n=${n}`);
    });

    await section("tasks", async () => {
      const tasks = await import("../lib/db/repos/tasks-drizzle");
      const t = await tasks.insertTaskDrizzle(U1, { title: "Drz Probe Task" });
      await db.update(schema.tasks).set({ id: T1 }).where(eq(schema.tasks.id, t.id));
      const got = await tasks.getTaskByIdDrizzle(T1);
      report("tasks", "insert+get", got?.title === "Drz Probe Task");
      const upd = await tasks.updateTaskByIdDrizzle(T1, { description: "d", gapThresholdSeconds: 300 });
      report("tasks", "update clears csv hash", upd?.description === "d" && upd.sheetCsvHash === null);
      report("tasks", "list", (await tasks.listTasksDrizzle()).some((x) => x.id === T1));
      report("tasks", "with sheet (none)", !(await tasks.listAllTasksWithSheetUrlDrizzle()).some((x) => x.id === T1));
      await tasks.setTaskLastSyncedAtDrizzle(T1, "2099-01-02T00:00:00.000Z");
      report("tasks", "last synced", (await tasks.getLastSyncedAtDrizzle()) !== null);
      await tasks.setTaskSheetCsvHashDrizzle(T1, "abc");
      await tasks.setTaskSyncErrorDrizzle(T1, "boom");
      const err = await tasks.getTaskByIdDrizzle(T1);
      report("tasks", "csv hash + sync error", err?.sheetCsvHash === "abc" && err.lastSyncError === "boom");
      await tasks.setTaskSyncErrorDrizzle(T1, null);
      const done = await tasks.markTaskCompletedDrizzle(T1, "2099-01-03");
      // Postgres echoes timestamptz with a space ("2099-01-03 00:00:00+00"),
      // so the assertion is prefix-based, like every PG date echo.
      report("tasks", "complete", String(done?.completedAt).startsWith("2099-01-03"));
      const range = await tasks.listCompletedTasksInRangeDrizzle("2099-01-01", "2099-12-31");
      report("tasks", "completed in range", range.some((x) => x.id === T1));
      const reopened = await tasks.markTaskUncompletedDrizzle(T1);
      report("tasks", "reopen", reopened?.completedAt === undefined);
      const archived = await tasks.setTaskArchivedDrizzle(T1, "2099-01-04T00:00:00.000Z");
      report("tasks", "archive", String(archived?.archivedAt).startsWith("2099-01-04"));
      const listed = await tasks.listArchivedTasksWithSheetUrlDrizzle();
      report("tasks", "archived with sheet (none, no sheet)", !listed.some((x) => x.id === T1));
      await tasks.updateTaskSheetColumnMapDrizzle(T1, '{"a":1}');
      await tasks.setTaskArchivedDrizzle(T1, null);
      const version = await tasks.getDataVersionDrizzle();
      report("tasks", "data version shape", version.split("|").length === 3, version);
      // W2: every timestamptz field must use the libsql ISO shape, never the
      // bare Postgres echo ("YYYY-MM-DD HH:mm:ss+00"). The `at` value is a
      // real synced timestamp, so it is a meaningful probe.
      report("tasks", "lastSyncedAt is ISO (W2)", !/\d \d\d:\d\d:\d\d/.test(version.split("|")[0]), version.split("|")[0]);
      const lastAt = await tasks.getLastSyncedAtDrizzle();
      report("tasks", "getLastSyncedAt is ISO (W2)", lastAt === null || /T\d\d:\d\d:\d\d(\.\d+)?Z$/.test(lastAt), String(lastAt));
      const taskById = await tasks.getTaskByIdDrizzle(T1);
      report(
        "tasks",
        "getTaskById timestamps are ISO (W2)",
        taskById !== undefined && /T\d\d:\d\d:\d\d(\.\d+)?Z$/.test(taskById.createdAt),
        taskById?.createdAt,
      );
      report("tasks", "delete", (await tasks.deleteTaskByIdDrizzle(T1)) === true);
    });

    await section("tracking", async () => {
      const tracking = await import("../lib/db/repos/tracking-drizzle");
      const rec = await tracking.insertTrackingRecordDrizzle(U1, {
        memberId: M1, rating: 4, contentHtml: "<p>drz</p>", recordDate: "2099-02-01",
      });
      report("tracking", "insert record", rec.memberId === M1 && rec.createdSequence >= 1);
      const task = await tracking.insertTrackingTaskDrizzle(U1, rec.id, { title: "drz task", progress: 10 });
      report("tracking", "insert task", task.recordId === rec.id);
      // D1: tracking_tasks.created_at is stored date-only (todayISO).
      report("tracking", "task createdAt date-only", /^\d{4}-\d{2}-\d{2}$/.test(task.createdAt), `createdAt=${task.createdAt}`);
      await tracking.replaceTrackingEvaluationsDrizzle(U1, rec.id, [{ areaId: "quality", score: 5 }]);
      const evals = await tracking.listEvaluationsByRecordsDrizzle(U1, [rec.id]);
      report("tracking", "evaluations", evals.length === 1 && evals[0].areaId === "quality");
      const byMember = await tracking.listTrackingByMemberDrizzle(U1, M1);
      report("tracking", "by member", byMember.some((r) => r.id === rec.id));
      const all = await tracking.listTrackingRecordsDrizzle(U1);
      report("tracking", "list", all.some((r) => r.id === rec.id));
      const byId = await tracking.getTrackingByIdDrizzle(U1, rec.id);
      report("tracking", "get by id", byId?.id === rec.id);
      const upd = await tracking.updateTrackingRecordDrizzle(U1, rec.id, { rating: 5 });
      report("tracking", "update", upd?.rating === 5 && !!upd.updatedAt);
      const byRecords = await tracking.listTrackingTasksByRecordsDrizzle(U1, [rec.id]);
      report("tracking", "tasks by records", byRecords.length === 1);
      report("tracking", "delete task", (await tracking.deleteTrackingTaskDrizzle(U1, task.id)) === true);
      await tracking.replaceTrackingEvaluationsDrizzle(U1, rec.id, []);
      report("tracking", "clear evals", (await tracking.listEvaluationsByRecordsDrizzle(U1, [rec.id])).length === 0);
      report("tracking", "delete record", (await tracking.deleteTrackingRecordDrizzle(U1, rec.id)) === true);
    });

    await section("notifications", async () => {
      const notifs = await import("../lib/db/repos/notifications-drizzle");
      const key = "drz-probe-notif-1";
      const first = await notifs.insertIdempotentDrizzle({
        recipientUserId: U1, recipientRole: null, type: "gap", severity: "info",
        metadata: { a: 1 }, uniqueKey: key,
      });
      const second = await notifs.insertIdempotentDrizzle({
        recipientUserId: U1, recipientRole: null, type: "gap", severity: "info",
        metadata: { a: 1 }, uniqueKey: key,
      });
      report("notifications", "idempotent 1 then 0", first === 1 && second === 0);
      // The recipient-role branch is OR'd with the user id, so passing a real
      // role ("supervisor") would mark REAL role-targeted notifications read.
      // A probe role that matches no real row isolates the check to the probe
      // user (matched by recipient_user_id).
      const probeRole = "drz-probe-role" as unknown as Parameters<typeof notifs.markAllReadDrizzle>[1];
      const unread = await notifs.listUnreadDrizzle(U1, probeRole);
      report("notifications", "unread", unread.some((n) => n.uniqueKey === key));
      const all = await notifs.listAllDrizzle(U1, probeRole);
      const row = all.find((n) => n.uniqueKey === key);
      report("notifications", "list + metadata", row?.metadata !== undefined && (row.metadata as { a: number }).a === 1);
      report("notifications", "get by id", (await notifs.getByIdDrizzle(row!.id))?.uniqueKey === key);
      report("notifications", "mark read", (await notifs.markReadDrizzle(row!.id, U1, probeRole)) === true);
      report("notifications", "mark all read count", (await notifs.markAllReadDrizzle(U1, probeRole)) >= 0);
    });

    await section("notification-prefs", async () => {
      const prefs = await import("../lib/db/repos/notification-prefs-drizzle");
      await prefs.setNotificationPrefsDrizzle(U1, { "*": { gap: false } });
      const got = await prefs.getNotificationPrefsDrizzle(U1);
      report("notification-prefs", "roundtrip", got["*"]?.gap === false);
      report("notification-prefs", "default ON helper", prefs.isTypeEnabled({}, null, "gap") === true);
      report("notification-prefs", "disabled helper", prefs.isTypeEnabled(got, null, "gap") === false);
    });

    await section("attendance", async () => {
      const att = await import("../lib/db/repos/attendance-drizzle");
      const marked = await att.markAttendanceDrizzle(U1, M1, "2099-02-02", "08:00");
      report("attendance", "mark", marked.markedAt === "08:00");
      const again = await att.markAttendanceDrizzle(U1, M1, "2099-02-02", "09:00");
      report("attendance", "first mark wins", again.markedAt === "08:00");
      report("attendance", "by member", (await att.listAttendanceByMemberDrizzle(U1, M1)).length >= 1);
      report("attendance", "by date", (await att.listAttendanceByDateDrizzle(U1, "2099-02-02")).length >= 1);
      report("attendance", "unmark", (await att.unmarkAttendanceDrizzle(U1, M1, "2099-02-02")) === true);
    });

    await section("timeoff", async () => {
      const timeoff = await import("../lib/db/repos/timeoff-drizzle");
      const created = await timeoff.insertTimeOffDrizzle(U1, {
        memberId: M1, startDate: "2099-02-10", endDate: "2099-02-12", type: "vacation",
      });
      report("timeoff", "insert pending", created.status === "pending");
      const upd = await timeoff.updateTimeOffStatusDrizzle(U1, created.id, "approved");
      report("timeoff", "approve", upd?.status === "approved");
      report("timeoff", "by member", (await timeoff.listTimeOffByMemberDrizzle(U1, M1)).some((t) => t.id === created.id));
      report("timeoff", "delete", (await timeoff.deleteTimeOffDrizzle(U1, created.id)) === true);
    });

    await section("boards", async () => {
      const boards = await import("../lib/db/repos/boards-drizzle");
      const b = await boards.insertBoardDrizzle(U1, "drz board");
      report("boards", "insert", b.name === "drz board");
      report("boards", "list", (await boards.listBoardsDrizzle(U1)).some((x) => x.id === b.id));
      report("boards", "get", (await boards.getBoardDrizzle(U1, b.id))?.id === b.id);
      const renamed = await boards.renameBoardDrizzle(U1, b.id, "drz board 2");
      report("boards", "rename", renamed?.name === "drz board 2");
      report("boards", "scene update", (await boards.updateBoardSceneDrizzle(U1, b.id, { elements: [] })) === true);
      const withScene = await boards.getBoardWithSceneDrizzle(U1, b.id);
      report("boards", "with scene", Array.isArray(withScene?.scene.elements));
      report("boards", "delete", (await boards.deleteBoardDrizzle(U1, b.id)) === true);
    });

    await section("login-logs", async () => {
      const logs = await import("../lib/db/repos/login-logs-drizzle");
      const log = await logs.insertLogDrizzle({
        personId: P1, email: "drz@example.com", loggedInAt: "2099-02-03T12:00:00.000Z",
        ip: "127.0.0.1", userAgent: "drz", matched: true,
      });
      report("login-logs", "insert", log.matched === true);
      await logs.updateLocationDrizzle(log.id, "DRZ");
      const recent = await logs.listRecentByPersonDrizzle(P1, 4);
      report("login-logs", "recent", recent.some((l) => l.id === log.id));
      const earlier = await logs.hasEarlierLoginTodayDrizzle(P1, "2099-02-03T15:00:00.000Z", "other-id");
      report("login-logs", "earlier today", earlier === true);
      const access = await logs.listAccessLogsDrizzle({ date: "2099-02-03" });
      report("login-logs", "access groups", access.some((g) => g.personId === P1));
      const page = await logs.listLogsByPersonDrizzle(P1, { offset: 0, limit: 10 });
      report("login-logs", "paged", page.total >= 1);
      const unmatched = await logs.insertLogDrizzle({
        personId: null, email: "unknown-drz@example.com", loggedInAt: "2099-02-03T13:00:00.000Z",
        ip: null, userAgent: null, matched: false,
      });
      report("login-logs", "unmatched", (await logs.listUnmatchedDrizzle(100)).some((l) => l.id === unmatched.id));
      await db.delete(schema.loginLogs).where(inArray(schema.loginLogs.id, [log.id, unmatched.id]));
    });

    await section("meetings", async () => {
      const meetings = await import("../lib/db/repos/meetings-drizzle");
      const people = await import("../lib/db/repos/people-drizzle");
      await people.setGoogleRefreshTokenDrizzle(P1, "drz-token");
      const replaced = await meetings.replaceMeetingsForDayDrizzle(P1, "2099-05-01", [
        { googleEventId: "drz-ev-1", title: "Drz", start: "2099-05-01T10:00:00Z", end: "2099-05-01T11:00:00Z", status: "confirmed" },
      ]);
      report("meetings", "replace reports new", replaced.newEventIds.includes("drz-ev-1"));
      const again = await meetings.replaceMeetingsForDayDrizzle(P1, "2099-05-01", [
        { googleEventId: "drz-ev-1", title: "Drz", start: "2099-05-01T10:00:00Z", end: "2099-05-01T11:00:00Z", status: "confirmed" },
      ]);
      report("meetings", "re-replace reports none new", again.newEventIds.length === 0);
      report("meetings", "by person+day", (await meetings.listMeetingsByPersonAndDayDrizzle(P1, "2099-05-01")).length === 1);
      report("meetings", "batch persons+dates", (await meetings.listMeetingsByPersonsAndDatesDrizzle([P1], ["2099-05-01"])).length === 1);
      report("meetings", "in window", (await meetings.listMeetingsInWindowDrizzle("2099-05-01T09:00:00Z", "2099-05-01T12:00:00Z")).length >= 1);
      report("meetings", "persons in range", (await meetings.listMeetingsByPersonsInRangeDrizzle([P1], "2099-05-01", "2099-05-01")).length === 1);
      report("meetings", "with calendar", (await meetings.listPersonsWithCalendarDrizzle()).some((p) => p.id === P1));
      report("meetings", "has calendar", (await meetings.personHasCalendarDrizzle(P1)) === true);
      await people.setGoogleRefreshTokenDrizzle(P1, null);
    });

    await section("peopleforce", async () => {
      const pf = await import("../lib/db/repos/peopleforce-drizzle");
      await pf.upsertPeopleForceLeavesDrizzle([{
        id: "drz-pf-1", personId: P1, memberId: M1, leaveType: "vacation",
        startsOn: "2099-06-01", endsOn: "2099-06-05", halfDay: null,
        employeeEmail: "drz@example.com", employeeName: "Drz Probe One", comment: "",
        approvals: [], attachments: [], createdAt: now, updatedAt: now,
      }]);
      report("peopleforce", "range", (await pf.getPeopleForceLeavesByRangeDrizzle("2099-06-01", "2099-06-30")).some((l) => l.id === "drz-pf-1"));
      const official = await pf.listOfficialOnDateDrizzle([P1], "2099-06-03");
      report("peopleforce", "official on date", official.some((o) => o.personId === P1));
      await pf.setPeopleForceMetaDrizzle("drz-probe-key", "v");
      report("peopleforce", "meta", (await pf.getPeopleForceMetaDrizzle("drz-probe-key")) === "v");
      await pf.upsertPeopleForceUnmatchedDrizzle({
        id: "drz-pf-u-1", employeeName: "Nobody", email: "nobody@example.com",
        leaveType: "vacation", startsOn: "2099-06-01", endsOn: "2099-06-02", createdAt: now,
      });
      report("peopleforce", "unmatched", (await pf.listPeopleForceUnmatchedDrizzle()).some((u) => u.id === "drz-pf-u-1"));
      report("peopleforce", "delete unmatched", (await pf.deletePeopleForceUnmatchedDrizzle("drz-pf-u-1")) === 1);
      // --- deletePeopleForceLeavesOutsideWindowDrizzle (probe-only) --------
      // Synthetic probe window that provably CONTAINS every real leave (real
      // data is 2024..2027; 1900..2999 cannot exclude it). Probe rows are
      // seeded strictly OUTSIDE that window, so the delete can only ever hit
      // probe rows. The guard aborts BEFORE deleting if any non-probe row
      // matches the exact predicate (ends_on < from OR starts_on > to).
      const winFrom = "1900-01-01";
      const winTo = "2999-12-31";
      const unsafeOutside = await db
        .select({ n: count() })
        .from(schema.peopleforceLeaves)
        .where(
          and(
            or(
              lt(schema.peopleforceLeaves.endsOn, winFrom),
              gt(schema.peopleforceLeaves.startsOn, winTo),
            ),
            notLike(schema.peopleforceLeaves.id, "drz-%"),
          ),
        );
      if (Number(unsafeOutside[0]?.n ?? 0) > 0) {
        abortUnsafe(
          `deletePeopleForceLeavesOutsideWindowDrizzle(${winFrom},${winTo}) would delete ${unsafeOutside[0].n} non-probe leave row(s)`,
        );
      }
      const pfProbe = (id: string, startsOn: string, endsOn: string) => ({
        id, personId: P1, memberId: M1, leaveType: "vacation", startsOn, endsOn,
        halfDay: null, employeeEmail: "drz@example.com", employeeName: "Drz Probe",
        comment: "", approvals: [], attachments: [], createdAt: now, updatedAt: now,
      });
      await pf.upsertPeopleForceLeavesDrizzle([
        pfProbe(PF_OUT_BEFORE, "1899-01-01", "1899-01-05"),
        pfProbe(PF_IN_WINDOW, "2099-01-01", "2099-01-05"),
        pfProbe(PF_OUT_AFTER, "3000-01-01", "3000-01-05"),
      ]);
      const deletedOutside = await pf.deletePeopleForceLeavesOutsideWindowDrizzle(winFrom, winTo);
      report("peopleforce", "outside window deletes only the 2 outside probes", deletedOutside === 2, `deleted=${deletedOutside}`);
      const outsideLeft = await db
        .select({ id: schema.peopleforceLeaves.id })
        .from(schema.peopleforceLeaves)
        .where(inArray(schema.peopleforceLeaves.id, [PF_OUT_BEFORE, PF_OUT_AFTER, PF_IN_WINDOW, "drz-pf-1"]));
      const outsideIds = outsideLeft.map((r) => r.id);
      report(
        "peopleforce",
        "inside probe survives; outside probes gone",
        outsideIds.includes(PF_IN_WINDOW) && outsideIds.includes("drz-pf-1") && !outsideIds.includes(PF_OUT_BEFORE) && !outsideIds.includes(PF_OUT_AFTER),
        JSON.stringify(outsideIds),
      );
      // Remove the surviving probe before the next check: it is inside the 2099
      // window and, without this, the except-not-in sweep below would count it.
      await db.delete(schema.peopleforceLeaves).where(eq(schema.peopleforceLeaves.id, PF_IN_WINDOW));

      // --- deletePeopleForceLeavesExceptNotInDrizzle (probe-only) ----------
      // Deletes IN-window rows whose id is not in keepIds. The 2099 window does
      // NOT overlap any real leave (they end well before 2099), so real data is
      // out of scope by construction; the guard re-checks it. Probe: one kept,
      // one dropped, both inside 2099.
      const keepIds = ["drz-pf-1", PF_KEEP];
      const unsafeInWindow = await db
        .select({ n: count() })
        .from(schema.peopleforceLeaves)
        .where(
          and(
            lte(schema.peopleforceLeaves.startsOn, "2099-12-31"),
            gte(schema.peopleforceLeaves.endsOn, "2099-01-01"),
            notInArray(schema.peopleforceLeaves.id, keepIds),
            notLike(schema.peopleforceLeaves.id, "drz-%"),
          ),
        );
      if (Number(unsafeInWindow[0]?.n ?? 0) > 0) {
        abortUnsafe(
          `deletePeopleForceLeavesExceptNotInDrizzle would delete ${unsafeInWindow[0].n} non-probe leave row(s) inside the 2099 window`,
        );
      }
      await pf.upsertPeopleForceLeavesDrizzle([
        pfProbe(PF_KEEP, "2099-02-01", "2099-02-05"),
        pfProbe(PF_DROP, "2099-02-10", "2099-02-15"),
      ]);
      const deletedInWindow = await pf.deletePeopleForceLeavesExceptNotInDrizzle(keepIds, "2099-01-01", "2099-12-31");
      report("peopleforce", "except-not-in deletes only the drop probe", deletedInWindow === 1, `deleted=${deletedInWindow}`);
      const keepLeft = await db
        .select({ id: schema.peopleforceLeaves.id })
        .from(schema.peopleforceLeaves)
        .where(inArray(schema.peopleforceLeaves.id, [PF_KEEP, PF_DROP]));
      const keepLeftIds = keepLeft.map((r) => r.id);
      report("peopleforce", "except-not-in keeps keep probe, drops drop probe", keepLeftIds.includes(PF_KEEP) && !keepLeftIds.includes(PF_DROP), JSON.stringify(keepLeftIds));
      await db.delete(schema.peopleforceLeaves).where(inArray(schema.peopleforceLeaves.id, [PF_IN_WINDOW, PF_KEEP]));
    });

    await section("task-bank", async () => {
      const bank = await import("../lib/db/repos/task-bank-drizzle");
      const created = await bank.createBankTaskDrizzle(U1, { title: "Drz Bank", link: "https://example.com/drz", scope: "shared" });
      report("task-bank", "create", created.scope === "shared");
      await db.update(schema.taskBank).set({ id: "drz-probe-bank-1" }).where(eq(schema.taskBank.id, created.id));
      const BID = "drz-probe-bank-1";
      report("task-bank", "visible", (await bank.listVisibleBankTasksDrizzle(U1)).some((t) => t.id === BID));
      report("task-bank", "get visible", (await bank.getVisibleBankTaskDrizzle(U1, BID))?.id === BID);
      const upd = await bank.updateBankTaskDrizzle(U1, BID, { title: "Drz Bank 2" });
      report("task-bank", "update", upd?.title === "Drz Bank 2");
      await bank.createBankTaskDrizzle(U1, { title: "Drz Bank B", link: "https://example.com/drz-b", scope: "shared" });
      await bank.moveBankTaskDrizzle(U1, BID, "down");
      report("task-bank", "move no-throw", true);
      const second = (await bank.listVisibleBankTasksDrizzle(U1)).find((t) => t.title === "Drz Bank B");
      if (second) await bank.deleteBankTaskDrizzle(U1, second.id);
      report("task-bank", "delete", (await bank.deleteBankTaskDrizzle(U1, BID)) === true);
    });

    await section("task-assignments", async () => {
      const bank = await import("../lib/db/repos/task-bank-drizzle");
      const assign = await import("../lib/db/repos/task-assignments-drizzle");
      const b = await bank.createBankTaskDrizzle(U1, { title: "Drz Assign Bank", link: "https://example.com/a", scope: "shared" });
      const res = await assign.assignManyDrizzle([
        { taskId: b.id, personId: P1, assignDate: "2099-07-10", assignedBy: U1, linkSnapshot: "https://example.com/a" },
        { taskId: b.id, personId: P1, assignDate: "2099-07-10", assignedBy: U1, linkSnapshot: "https://example.com/a" },
      ]);
      report("task-assignments", "assign dedupes", res.assigned === 1 && res.skipped === 1, JSON.stringify(res));
      report("task-assignments", "by date", (await assign.listByDateDrizzle("2099-07-10")).length === 1);
      report("task-assignments", "range", (await assign.listByRangeDrizzle("2099-07-01", "2099-07-31")).length === 1);
      report("task-assignments", "for person", (await assign.listForPersonOnDateDrizzle(P1, "2099-07-10")).length === 1);
      const only = (await assign.listForPersonOnDateDrizzle(P1, "2099-07-10"))[0];
      const moved = await assign.movePersonAssignmentDrizzle(P1, "2099-07-10", only.id, "down");
      report("task-assignments", "move single = noop", moved.length === 1);
      report("task-assignments", "unassign", (await assign.unassignDrizzle(only.id)) === true);
      await bank.deleteBankTaskDrizzle(U1, b.id);
    });

    await section("task-open-events", async () => {
      const bank = await import("../lib/db/repos/task-bank-drizzle");
      const assign = await import("../lib/db/repos/task-assignments-drizzle");
      const events = await import("../lib/db/repos/task-open-events-drizzle");
      const b = await bank.createBankTaskDrizzle(U1, { title: "Drz Open Bank", link: "https://example.com/o", scope: "shared" });
      await assign.assignManyDrizzle([
        { taskId: b.id, personId: P1, assignDate: "2099-07-11", assignedBy: U1, linkSnapshot: "https://example.com/o" },
      ]);
      const list = await assign.listForPersonOnDateDrizzle(P1, "2099-07-11");
      const ev = await events.recordOpenDrizzle({ assignmentId: list[0].id, openedAt: "2099-07-11T10:00:00Z", ip: null, userAgent: null });
      report("task-open-events", "record", !!ev.id);
      report("task-open-events", "first open", String(await events.firstOpenDrizzle(list[0].id)).startsWith("2099-07-11"));
      report("task-open-events", "count", (await events.openCountDrizzle(list[0].id)) === 1);
      const summary = await events.summaryForDateDrizzle("2099-07-11");
      report("task-open-events", "summary", summary.length === 1 && summary[0].opens === 1);
      await assign.unassignDrizzle(list[0].id);
      await bank.deleteBankTaskDrizzle(U1, b.id);
    });

    await section("task-groups", async () => {
      const groups = await import("../lib/db/repos/task-groups-drizzle");
      const gid = await groups.createGroupDrizzle(U1, "drz group");
      await groups.setGroupMembersDrizzle(gid, [P1, P2, P1]);
      const got = await groups.getGroupByIdDrizzle(gid);
      report("task-groups", "members deduped", got?.members.length === 2);
      report("task-groups", "list", (await groups.listGroupsDrizzle()).some((g) => g.id === gid));
      report("task-groups", "rename", (await groups.updateGroupNameDrizzle(gid, "drz group 2")) === true);
      const active = await groups.resolveGroupActivePersonIdsDrizzle(gid);
      report("task-groups", "resolve active", active.includes(P1) && active.includes(P2), JSON.stringify(active));
      report("task-groups", "delete", (await groups.deleteGroupDrizzle(gid)) === true);
    });

    await section("daily-guardia", async () => {
      const guardia = await import("../lib/db/repos/daily-guardia-drizzle");
      const claimed = await guardia.claimDailyGuardiaPostDrizzle({
        calendarDate: "2099-08-03", businessDayIndex: 1,
        supersGroupKey: "a", supersLabel: "A", ignawebGroupKey: "b", ignawebLabel: "B",
        slackChannelId: "DRZ",
      });
      report("daily-guardia", "claim", claimed?.status === "pending");
      const fact = await guardia.upsertDailyGuardiaFunFactDrizzle({ factText: "Drz fact unique 2099" });
      report("daily-guardia", "fun fact created", fact.created === true);
      const factAgain = await guardia.upsertDailyGuardiaFunFactDrizzle({ factText: "Drz fact unique 2099" });
      report("daily-guardia", "fun fact deduped", factAgain.created === false && factAgain.id === fact.id);
      await guardia.completeDailyGuardiaPostDrizzle("2099-08-03", { ok: true, funFactId: fact.id, renderedText: "hi" });
      const done = await guardia.getDailyGuardiaPostDrizzle("2099-08-03");
      report("daily-guardia", "complete posted", done?.status === "posted" && done.funFactId === fact.id);
      await guardia.claimDailyGuardiaPostDrizzle({
        calendarDate: "2099-08-05", businessDayIndex: 2,
        supersGroupKey: "a", supersLabel: "A", ignawebGroupKey: "b", ignawebLabel: "B",
        slackChannelId: "DRZ",
      });
      await guardia.markDailyGuardiaFactAttemptedDrizzle("2099-08-05", "api down");
      const attempted = await guardia.getDailyGuardiaPostDrizzle("2099-08-05");
      report("daily-guardia", "fact attempted", attempted?.funFactAttempted === true);
      await guardia.markDailyGuardiaSkippedDrizzle("2099-08-06", "weekend");
      report("daily-guardia", "skipped", (await guardia.getDailyGuardiaPostDrizzle("2099-08-06"))?.status === "skipped");
      report("daily-guardia", "list", (await guardia.listDailyGuardiaPostsDrizzle(100)).length >= 3);
      await guardia.deleteDailyGuardiaPostDrizzle("2099-08-03");
      await guardia.deleteDailyGuardiaPostDrizzle("2099-08-05");
      await guardia.deleteDailyGuardiaPostDrizzle("2099-08-06");
      await db.delete(schema.dailyGuardiaFunFacts).where(eq(schema.dailyGuardiaFunFacts.id, fact.id));
    });

    await section("initiatives", async () => {
      const init = await import("../lib/db/repos/initiatives-drizzle");
      await init.upsertInitiativeDrizzle({ schemaId: "drz-probe-schema", name: "Drz Initiative" });
      report("initiatives", "catalog", (await init.getInitiativeDrizzle("drz-probe-schema"))?.name === "Drz Initiative");
      await init.upsertDeliveryDrizzle({
        eventId: 1, schemaId: "drz-probe-schema", taskId: "drz-task",
        rpcUsername: "drz.user", submittedAt: "2099-06-15T12:00:00Z", durationSeconds: "90",
      });
      await init.upsertDeliveriesBatchDrizzle([{
        eventId: 2, schemaId: "drz-probe-schema", taskId: "drz-task",
        rpcUsername: "drz.user", submittedAt: "2099-06-16T12:00:00Z", durationSeconds: 30,
      }]);
      const byDate = await init.listDeliveriesByDateDrizzle("2099-06-15");
      report("initiatives", "by date + art derive", byDate.some((d) => d.eventId === 1 && d.artDate === "2099-06-15"));
      report("initiatives", "by date+schema", (await init.listDeliveriesByDateAndSchemaDrizzle("2099-06-16", "drz-probe-schema")).length === 1);
      report("initiatives", "range", (await init.listDeliveriesByRangeDrizzle("2099-06-01", "2099-06-30")).length === 2);
      report("initiatives", "range+schema", (await init.listDeliveriesByRangeAndSchemaDrizzle("2099-06-01", "2099-06-30", "drz-probe-schema")).length === 2);
      report("initiatives", "active schemas", (await init.listActiveInitiativeSchemasDrizzle("2099-06-15")).some((i) => i.schemaId === "drz-probe-schema"));
      report("initiatives", "catalog list", (await init.listInitiativesDrizzle()).some((i) => i.schemaId === "drz-probe-schema"));
      await init.deleteInitiativeDrizzle("drz-probe-schema");
      report("initiatives", "delete", (await init.getInitiativeDrizzle("drz-probe-schema")) === undefined);
    });

    await section("gap-justifications", async () => {
      const gaps = await import("../lib/db/repos/gap-justifications-drizzle");
      const sheets = await gaps.createJustificationDrizzle({
        taskId: T1, memberId: M1, gapDate: "2099-07-02",
        windowFrom: "09:00", windowTo: "10:00", minutes: 60,
        motive: "drz sheets", authorUserId: U1,
      });
      report("gap-justifications", "sheets create", sheets.personId === null && sheets.minutes === 60);
      const supa = await gaps.createJustificationDrizzle({
        taskId: "supabase:drz-schema", memberId: "", personId: P1, gapDate: "2099-07-02",
        windowFrom: "09:00", windowTo: "10:00", minutes: 60,
        motive: "drz supabase", link: "https://example.com/x", authorUserId: U1,
      });
      report("gap-justifications", "supabase create", supa.memberId === "" && supa.personId === P1);
      report("gap-justifications", "get by id", (await gaps.getJustificationByIdDrizzle(sheets.id))?.id === sheets.id);
      report("gap-justifications", "range", (await gaps.getActiveForRangeDrizzle("2099-07-01", "2099-07-31")).length >= 2);
      report("gap-justifications", "task+member", (await gaps.listActiveForTaskMemberDrizzle(T1, M1, "2099-07-01", "2099-07-31")).length === 1);
      report("gap-justifications", "task+person", (await gaps.listActiveForTaskPersonDrizzle("supabase:drz-schema", P1, "2099-07-01", "2099-07-31")).length === 1);
      report("gap-justifications", "supabase task", (await gaps.listActiveForSupabaseTaskDrizzle("supabase:drz-schema", "2099-07-01", "2099-07-31")).length === 1);
      const voided = await gaps.voidJustificationByIdDrizzle(sheets.id, U1);
      report("gap-justifications", "void", voided.status === "voided");
      report("gap-justifications", "voided list", (await gaps.listVoidedForTaskMemberDrizzle(T1, M1, "2099-07-01", "2099-07-31")).length === 1);
      report("gap-justifications", "voided person (0)", (await gaps.listVoidedForTaskPersonDrizzle("supabase:drz-schema", P1, "2099-07-01", "2099-07-31")).length === 0);
      const history = await gaps.listHistoryGroupedDrizzle("2099-07-01", "2099-07-31");
      report("gap-justifications", "history grouped", history.some((s) => s.users.length > 0));
      report("gap-justifications", "key helpers", gaps.gapJustificationKey(T1, M1, "2099-07-02", "09:00", "10:00") === gaps.gapJustificationKeyOf(sheets));
      await db.delete(schema.gapJustifications).where(inArray(schema.gapJustifications.id, [sheets.id, supa.id]));
    });

    await section("vacations", async () => {
      const vac = await import("../lib/db/repos/vacations-drizzle");
      const r1 = await vac.insertVacationRequestDrizzle({
        userId: U1, memberId: M1, celula: "DRZ-CELULA",
        blocks: [{ startDate: "2099-03-02", endDate: "2099-03-08" }],
      });
      report("vacations", "insert", r1.blocks.length === 1 && r1.status === "pending");
      let own = false;
      try {
        await vac.insertVacationRequestDrizzle({
          userId: U1, memberId: M1, celula: "DRZ-CELULA",
          blocks: [{ startDate: "2099-03-05", endDate: "2099-03-11" }],
        });
      } catch (e) {
        own = e instanceof vac.VacationOwnConflictError;
      }
      report("vacations", "own conflict", own);
      let other = false;
      try {
        await vac.insertVacationRequestDrizzle({
          userId: U2, memberId: M2, celula: "DRZ-CELULA",
          blocks: [{ startDate: "2099-03-05", endDate: "2099-03-11" }],
        });
      } catch (e) {
        other = e instanceof vac.VacationConflictError;
      }
      report("vacations", "cell conflict", other);
      const edited = await vac.updateVacationRequestBlocksDrizzle(r1.id, {
        blocks: [{ startDate: "2099-03-09", endDate: "2099-03-15" }], celula: "DRZ-CELULA",
      });
      report("vacations", "edit resets approvals", edited.blocks[0].startDate === "2099-03-09");
      const approved = await vac.setVacationApprovalDrizzle(r1.id, "status_supervisor", "approved", null);
      report("vacations", "approve", approved?.statusSupervisor === "approved");
      report("vacations", "by celula", (await vac.listVacationsByCelulaDrizzle("DRZ-CELULA")).some((r) => r.id === r1.id));
      report("vacations", "by member", (await vac.listVacationsByMemberDrizzle(M1)).some((r) => r.id === r1.id));
      report("vacations", "get", (await vac.getVacationRequestDrizzle(r1.id))?.id === r1.id);
      const cancelled = await vac.cancelVacationRequestDrizzle(r1.id);
      report("vacations", "cancel", cancelled?.cancelledAt !== null);
      await db.delete(schema.vacationBlocks).where(eq(schema.vacationBlocks.requestId, r1.id));
      await db.delete(schema.vacationRequests).where(eq(schema.vacationRequests.id, r1.id));
    });

    await section("supervisor-vacations", async () => {
      const svac = await import("../lib/db/repos/supervisor-vacations-drizzle");
      const s1 = await svac.insertSupervisorVacationRequestDrizzle({
        userId: U1, celula: "DRZ-CELULA", blocks: [{ startDate: "2099-04-06", endDate: "2099-04-12" }],
      });
      report("supervisor-vacations", "insert", s1.status === "pending");
      let conflict = false;
      try {
        await svac.insertSupervisorVacationRequestDrizzle({
          userId: U2, celula: "OTHER", blocks: [{ startDate: "2099-04-08", endDate: "2099-04-14" }],
        });
      } catch (e) {
        conflict = e instanceof svac.VacationConflictError;
      }
      report("supervisor-vacations", "global cell conflict", conflict);
      const approved = await svac.setSupervisorVacationStatusDrizzle(s1.id, "approved");
      report("supervisor-vacations", "approve", approved?.status === "approved");
      report("supervisor-vacations", "by celula", (await svac.listSupervisorVacationsByCelulaDrizzle("DRZ-CELULA")).some((r) => r.id === s1.id));
      report("supervisor-vacations", "all", (await svac.listAllSupervisorVacationsDrizzle()).some((r) => r.id === s1.id));
      report("supervisor-vacations", "by user", (await svac.listSupervisorVacationsByUserDrizzle(U1)).some((r) => r.id === s1.id));
      report("supervisor-vacations", "get", (await svac.getSupervisorVacationRequestDrizzle(s1.id))?.id === s1.id);
      const cfg = await svac.upsertSupervisorVacationConfigDrizzle(U1, { maxBlocks: 3, updatedBy: U1 });
      report("supervisor-vacations", "config upsert", cfg.maxBlocks === 3);
      report("supervisor-vacations", "config get", (await svac.getSupervisorVacationConfigDrizzle(U1)).maxBlocks === 3);
      const cancelled = await svac.setSupervisorVacationStatusDrizzle(s1.id, "cancelled");
      report("supervisor-vacations", "cancel approved", cancelled?.status === "cancelled");
      await db.delete(schema.vacationSupervisorBlocks).where(eq(schema.vacationSupervisorBlocks.requestId, s1.id));
      await db.delete(schema.vacationSupervisorRequests).where(eq(schema.vacationSupervisorRequests.id, s1.id));
      await db.delete(schema.vacationSupervisorConfig).where(eq(schema.vacationSupervisorConfig.userId, U1));
    });

    await section("vacation-config", async () => {
      const cfg = await import("../lib/db/repos/vacation-config-drizzle");
      const def = await cfg.getVacationUserConfigDrizzle(M1);
      report("vacation-config", "defaults", def.maxBlocks === 2 && def.seniorityYears === 0);
      const up = await cfg.upsertVacationUserConfigDrizzle(M1, { seniorityYears: 5, maxBlocks: 3, updatedBy: U1 });
      report("vacation-config", "upsert", up.seniorityYears === 5 && up.maxBlocks === 3);
      await db.delete(schema.vacationUserConfig).where(eq(schema.vacationUserConfig.memberId, M1));
    });

    await section("task-sheets", async () => {
      const sheets = await import("../lib/db/repos/task-sheets-drizzle");
      await sheets.replaceTaskSheetMembersDrizzle(T1, [{ memberId: M1, sheetUser: "drz.user" }]);
      report("task-sheets", "members replace+list", (await sheets.listTaskSheetMembersDrizzle(T1)).length === 1);
      await sheets.upsertTaskSheetMemberDrizzle(T1, M1, "drz.user2");
      report("task-sheets", "member upsert", (await sheets.listTaskSheetMembersDrizzle(T1))[0].sheetUser === "drz.user2");
      const first = await sheets.insertSheetRowsDrizzle(T1, [{
        memberId: M1, date: "2099-07-01", result: "done",
        timestampStart: null, timestampEnd: null, elapsedSeconds: null, sortOrder: 1,
      }]);
      report("task-sheets", "insert rows", first.inserted === 1, JSON.stringify(first));
      const backfill = await sheets.insertSheetRowsDrizzle(T1, [{
        memberId: M1, date: "2099-07-01", result: "done",
        timestampStart: "2099-07-01 09:00:00", timestampEnd: "2099-07-01 09:05:00",
        elapsedSeconds: 300, sortOrder: 1,
      }]);
      report("task-sheets", "timestamp backfill", backfill.updated === 1, JSON.stringify(backfill));
      report("task-sheets", "list rows", (await sheets.listSheetRowsDrizzle(T1, M1, "2099-07-01")).length >= 1);
      report("task-sheets", "all rows", (await sheets.listAllSheetRowsDrizzle(T1)).length >= 1);
      report("task-sheets", "from date", (await sheets.listSheetRowsFromDateDrizzle(T1, "2099-07-01")).length >= 1);
      report("task-sheets", "by dates", (await sheets.listSheetRowsByDatesDrizzle(T1, ["2099-07-01"])).length >= 1);
      report("task-sheets", "by member+dates", (await sheets.listSheetRowsByMemberAndDatesDrizzle(T1, M1, ["2099-07-01"])).length >= 1);
      report("task-sheets", "by members", (await sheets.listSheetRowsByMembersDrizzle(T1, [M1])).length >= 1);
      report("task-sheets", "members+date", (await sheets.listSheetRowsByMembersAndDateDrizzle([M1], "2099-07-01")).length >= 1);
      report("task-sheets", "members+dates", (await sheets.listSheetRowsByMembersAndDatesDrizzle([M1], ["2099-07-01"])).length >= 1);
      await sheets.upsertDayStatDrizzle(T1, M1, "2099-07-01", "done", 5,
        { avgElapsedSeconds: 300, minElapsedSeconds: 300, maxElapsedSeconds: 300, rowsWithElapsed: 1 },
        { totalGapSeconds: 0, maxGapSeconds: 0, gapCount: 0, coverageStart: "09:00", coverageEnd: "09:05" });
      await sheets.upsertDayStatsBatchDrizzle([{
        taskId: T1, memberId: M1, date: "2099-07-02", result: "done", count: 2,
      }]);
      report("task-sheets", "stats range", (await sheets.listStatsInRangeDrizzle(T1, [M1], "2099-07-01", "2099-07-31")).length === 2);
      report("task-sheets", "stats all time", (await sheets.listStatsAllTimeDrizzle(T1, [M1])).length === 2);
      report("task-sheets", "stats by dates", (await sheets.listStatsByDatesDrizzle(T1, ["2099-07-01"])).length === 1);
      report("task-sheets", "latest stat date", (await sheets.getLatestStatDateDrizzle(T1, [M1])) === "2099-07-02");
      const elapsed = await sheets.getTaskElapsedSummaryDrizzle(T1, [M1]);
      report("task-sheets", "elapsed summary", elapsed.avgElapsedSeconds === 300, JSON.stringify(elapsed));
      await sheets.upsertTaskSheetDerivedDrizzle(T1, '{"v":1}', 300, "2099-07-03T00:00:00.000Z");
      report("task-sheets", "derived", (await sheets.getTaskSheetDerivedDrizzle(T1))?.payload === '{"v":1}');
      const goal = await sheets.insertTaskGoalDrizzle(U1, { taskId: T1, name: "drz goal", target: 10, type: "daily", memberIds: [M1] });
      report("task-sheets", "goal insert", goal.memberIds.includes(M1));
      report("task-sheets", "goal get", (await sheets.getTaskGoalDrizzle(U1, goal.id))?.id === goal.id);
      report("task-sheets", "goals list", (await sheets.listTaskGoalsDrizzle(U1)).some((g) => g.id === goal.id));
      report("task-sheets", "active daily", (await sheets.listAllActiveDailyGoalsDrizzle()).some((g) => g.id === goal.id));
      const gupd = await sheets.updateTaskGoalDrizzle(U1, goal.id, { target: 20 });
      report("task-sheets", "goal update", gupd?.target === 20);
      const gstatus = await sheets.setTaskGoalStatusDrizzle(U1, goal.id, "archived");
      report("task-sheets", "goal status", gstatus?.status === "archived");
      await sheets.setTaskGoalStatusDrizzle(U1, goal.id, "active");
      const garch = await sheets.archiveTaskGoalWithPeriodDrizzle(U1, goal.id, "2099-07-01", "2099-07-01");
      report("task-sheets", "goal archive", garch?.status === "archived");
      report("task-sheets", "goal delete", (await sheets.deleteTaskGoalDrizzle(U1, goal.id)) === true);
      await sheets.upsertTaskDayFirstRowDrizzle(T1, M1, "2099-07-01", {
        timestampStart: "2099-07-01 09:00:00", timestampEnd: "2099-07-01 09:05:00",
        elapsedSeconds: 300, result: "done",
      });
      report("task-sheets", "day first rows", (await sheets.listTaskDayFirstRowsDrizzle(T1, ["2099-07-01"])).length === 1);
      await db.delete(schema.taskSheetRows).where(eq(schema.taskSheetRows.taskId, T1));
      await db.delete(schema.taskDailyStats).where(eq(schema.taskDailyStats.taskId, T1));
      await db.delete(schema.taskDayFirstRows).where(eq(schema.taskDayFirstRows.taskId, T1));
      await db.delete(schema.taskSheetDerived).where(eq(schema.taskSheetDerived.taskId, T1));
      await db.delete(schema.taskSheetMembers).where(eq(schema.taskSheetMembers.taskId, T1));
    });

    await section("weekend", async () => {
      const weekend = await import("../lib/db/repos/weekend-drizzle");
      const pollId = await weekend.upsertWeekendPollDrizzle({
        channelId: "DRZ-CH", messageTs: "2099.01",
        saturdayDate: "2099-09-05", sundayDate: "2099-09-06", rawText: "drz poll",
      });
      report("weekend", "poll upsert", !!pollId);
      report("weekend", "poll get", (await weekend.getWeekendPollDrizzle("DRZ-CH", "2099.01"))?.id === pollId);
      report("weekend", "polls list", (await weekend.listWeekendPollsDrizzle(10, "DRZ-CH")).some((p) => p.id === pollId));
      const inserted = await weekend.replaceWeekendPollReactionsDrizzle(pollId, [
        { slackUserId: "DRZ-U1", personId: P1, dayChoice: "saturday", conflict: 0 },
        { slackUserId: "DRZ-U2", personId: null, dayChoice: "none", conflict: 0 },
      ]);
      report("weekend", "reactions (none filtered)", inserted === 1);
      const withReactions = await weekend.listWeekendPollsWithReactionsDrizzle(10, "DRZ-CH");
      report("weekend", "polls with reactions", withReactions.some((p) => p.reactions.length === 1));
      report("weekend", "channel counts", (await weekend.listWeekendPollChannelCountsDrizzle()).some((c) => c.channelId === "DRZ-CH"));
      await weekend.replaceWeekendPollReactionsDrizzle(pollId, [
        { slackUserId: "DRZ-U9", personId: null, dayChoice: "sunday", conflict: 0 },
      ]);
      report("weekend", "backfill", (await weekend.backfillWeekendReactionPersonDrizzle("DRZ-U9", P2)) === 1);
      report("weekend", "clear backfill", (await weekend.clearWeekendReactionPersonDrizzle("DRZ-U9", P2)) === 1);
      report("weekend", "scan watermark", (await weekend.hasWeekendScanSinceDrizzle("2000-01-01T00:00:00.000Z")) === true);
      await weekend.setWeekendPollDatesDrizzle(pollId, "2099-09-05", "2099-09-06");
      await weekend.upsertWeekendAssignmentDrizzle("2099-09-05", P1, U1);
      await weekend.upsertWeekendAssignmentDrizzle("2099-09-05", P1, U1);
      report("weekend", "assignment idempotent", (await weekend.getWeekendAssignmentsInRangeDrizzle("2099-09-01", "2099-09-30")).filter((a) => a.personId === P1).length === 1);
      report("weekend", "on duty toggle", (await weekend.setWeekendOnDutyDrizzle("2099-09-05", P1, true)) === true);
      const worked = await weekend.getWorkedLastWeekendDrizzle("2099-09-10");
      report("weekend", "worked last weekend", worked.has(P1));
      const byDay = await weekend.getWorkedLastWeekendByDayDrizzle("2099-09-10");
      report("weekend", "worked by day", byDay.saturday.has(P1));
      report("weekend", "guard history", (await weekend.getGuardHistoryDrizzle(P1)).includes("2099-09-05"));
      await weekend.upsertWeekendQuotaDrizzle("2099-09-05", 3);
      report("weekend", "quota", (await weekend.getWeekendQuotaDrizzle("2099-09-05")) === 3);
      await weekend.deleteWeekendQuotaDrizzle("2099-09-05");
      report("weekend", "quota delete", (await weekend.getWeekendQuotaDrizzle("2099-09-05")) === undefined);
      await weekend.addManualCandidateDrizzle("DRZ-CELULA", P1, "both", U1);
      report("weekend", "manual candidate", (await weekend.listManualCandidatesDrizzle("DRZ-CELULA")).some((c) => c.personId === P1));
      await weekend.deleteManualCandidateDrizzle("DRZ-CELULA", P1);
      // deleteAllManualCandidatesDrizzle is a GLOBAL destructive op: running it
      // here would wipe real candidates. Coverage is limited to the safety
      // guard proving no non-probe candidate exists before it could ever run.
      const realCandidates = await db
        .select({ id: schema.weekendManualCandidates.id })
        .from(schema.weekendManualCandidates)
        .where(notLike(schema.weekendManualCandidates.celula, "DRZ-%"));
      report("weekend", "delete-all manual candidates is guarded (probe-only)", realCandidates.length === 0, `real=${realCandidates.length}`);
      await weekend.upsertWeekendDraftDrizzle({
        weekendKey: "2099-09-05|2099-09-06", saturdayDate: "2099-09-05", sundayDate: "2099-09-06",
        payload: '{"v":1}', updatedBy: U1, updatedByName: "drz",
      });
      report("weekend", "draft", (await weekend.getWeekendDraftDrizzle("2099-09-05|2099-09-06"))?.payload === '{"v":1}');
      await weekend.clearWeekendDraftDrizzle("2099-09-05|2099-09-06");
      report("weekend", "draft clear", (await weekend.getWeekendDraftDrizzle("2099-09-05|2099-09-06")) === undefined);
      const celulas = await weekend.listAllWeekendCelulasDrizzle();
      report("weekend", "celulas list", celulas.includes("DRZ-CELULA"));
      const scan = await weekend.requestWeekendScanDrizzle(U1);
      report("weekend", "scan queued", scan.status === "pending");
      const scanAgain = await weekend.requestWeekendScanDrizzle(U1);
      report("weekend", "scan idempotent", scanAgain.id === scan.id);
      const status = await weekend.getWeekendSyncStatusDrizzle();
      report("weekend", "sync status pending", status.pending === true);
      const claimed = await weekend.claimNextWeekendSyncRequestDrizzle();
      report("weekend", "claim", claimed?.id === scan.id && claimed.status === "running");
      await weekend.completeWeekendSyncRequestDrizzle(scan.id, true, "drz ok");
      const post = await weekend.requestWeekendPostDrizzle(
        { channelId: "DRZ-CH", text: "hi", saturdayDate: "2099-09-05", sundayDate: "2099-09-06" }, U1,
      );
      await weekend.completeWeekendSyncRequestDrizzle(post.id, false, "drz fail");
      report("weekend", "post queue", !!post.id);
      await db.delete(schema.weekendSyncRequests).where(inArray(schema.weekendSyncRequests.id, [scan.id, post.id]));
      await weekend.deleteWeekendAssignmentDrizzle("2099-09-05", P1);
      await weekend.deleteWeekendAssignmentsForDateDrizzle("2099-09-06");
      await db.delete(schema.weekendPollReactions).where(eq(schema.weekendPollReactions.pollId, pollId));
      await db.delete(schema.weekendPolls).where(eq(schema.weekendPolls.id, pollId));

      // --- deleteWeekendPollsExceptDrizzle (probe-only) --------------------
      // The function purges EVERY poll channel except the one passed. Calling it
      // with a probe keep channel against shared data would delete real polls,
      // so the keep channel is DERIVED from the real polls (all must fit in one
      // channel) and the guard aborts if any non-probe poll would still be
      // deleted. The dropped probes live in two dedicated probe channels.
      const realChannels = await db
        .selectDistinct({ channelId: schema.weekendPolls.channelId })
        .from(schema.weekendPolls)
        .where(notLike(schema.weekendPolls.id, "drz-%"));
      if (realChannels.length > 1) {
        abortUnsafe(
          `deleteWeekendPollsExceptDrizzle: real polls span ${realChannels.length} channels, so a single keep channel cannot protect them all`,
        );
      }
      const keepChannel = realChannels[0]?.channelId ?? "drz-probe-keep-ch";
      const unsafePolls = await db
        .select({ n: count() })
        .from(schema.weekendPolls)
        .where(and(ne(schema.weekendPolls.channelId, keepChannel), notLike(schema.weekendPolls.id, "drz-%")));
      if (Number(unsafePolls[0]?.n ?? 0) > 0) {
        abortUnsafe(
          `deleteWeekendPollsExceptDrizzle("${keepChannel}") would delete ${unsafePolls[0].n} non-probe poll(s)`,
        );
      }
      await db
        .insert(schema.weekendPolls)
        .values([
          { id: WP_KEEP, channelId: keepChannel, messageTs: "2099.keep", saturdayDate: "2099-09-12", sundayDate: "2099-09-13", rawText: "drz keep", scannedAt: now },
          { id: WP_DROP_A, channelId: "drz-probe-ch-a", messageTs: "2099.drop.a", saturdayDate: "2099-09-12", sundayDate: "2099-09-13", rawText: "drz drop a", scannedAt: now },
          { id: WP_DROP_B, channelId: "drz-probe-ch-b", messageTs: "2099.drop.b", saturdayDate: "2099-09-12", sundayDate: "2099-09-13", rawText: "drz drop b", scannedAt: now },
        ])
        .onConflictDoNothing();
      await db
        .insert(schema.weekendPollReactions)
        .values([
          { id: WP_RXN_A, pollId: WP_DROP_A, slackUserId: "DRZ-PU1", personId: P1, dayChoice: "saturday", conflict: 0, createdAt: now },
        ])
        .onConflictDoNothing();
      const purged = await weekend.deleteWeekendPollsExceptDrizzle(keepChannel);
      report("weekend", "purge deletes only the 2 probe drop channels", purged.polls === 2 && purged.reactions === 1, JSON.stringify(purged));
      const keepProbe = await weekend.getWeekendPollDrizzle(keepChannel, "2099.keep");
      report("weekend", "purge keeps the kept-channel probe", keepProbe?.id === WP_KEEP);
      const dropsLeft = await db
        .select({ id: schema.weekendPolls.id })
        .from(schema.weekendPolls)
        .where(inArray(schema.weekendPolls.id, [WP_DROP_A, WP_DROP_B]));
      report("weekend", "purge removed both drop probes", dropsLeft.length === 0, JSON.stringify(dropsLeft));
      await db.delete(schema.weekendPollReactions).where(eq(schema.weekendPollReactions.pollId, WP_KEEP));
      await db.delete(schema.weekendPolls).where(eq(schema.weekendPolls.id, WP_KEEP));
      report("weekend", "last scan (null ok)", (await weekend.getLastWeekendScanAtDrizzle()) !== undefined);
    });

    await section("weekend-board", async () => {
      const board = await import("../lib/db/repos/weekend-board-drizzle");
      const BID = "drz-probe-board";
      const initial = await board.getBoardStateDrizzle(BID);
      report("weekend-board", "create empty", initial.revision === 0 && initial.changed === false);
      const noop = await board.applyBoardMutationDrizzle((payload) => ({ payload, changed: false }), BID);
      report("weekend-board", "noop", noop.changed === false && noop.reason === "noop");
      const changed = await board.applyBoardMutationDrizzle(
        (payload) => ({ payload: { ...payload, onDuty: [...payload.onDuty, "drz-x"] }, changed: true }), BID,
      );
      report("weekend-board", "CAS write", changed.changed === true && changed.revision === 1);
      const reread = await board.getBoardStateDrizzle(BID);
      report("weekend-board", "persisted", reread.payload.onDuty.includes("drz-x"));
      const adopted = await board.ensureWeekendLifecycleDrizzle({ weekendKey: "2099-09-05|2099-09-06", weekendOver: false }, BID);
      report("weekend-board", "lifecycle adopts null key", adopted?.changed === true);
      const lifecycle = await board.getBoardLifecycleDrizzle(BID);
      report("weekend-board", "lifecycle read", lifecycle?.weekendKey === "2099-09-05|2099-09-06");
      const nothing = await board.ensureWeekendLifecycleDrizzle({ weekendKey: "2099-09-05|2099-09-06", weekendOver: false }, BID);
      report("weekend-board", "lifecycle noop", nothing === null);
      await db.delete(schema.weekendBoardState).where(eq(schema.weekendBoardState.id, BID));
    });

    await section("rpc-links", async () => {
      const rpc = await import("../lib/db/repos/rpc-links-drizzle");
      await rpc.upsertRpcPersonLinkDrizzle("Drz.User", P1, U1);
      report("rpc-links", "normalized get", (await rpc.getRpcPersonLinkDrizzle("drz.user"))?.personId === P1);
      const map = await rpc.getRpcPersonLinksMapDrizzle(["DRZ.USER", "unknown"]);
      report("rpc-links", "map", map.get("drz.user") === P1 && !map.has("unknown"));
      report("rpc-links", "list", (await rpc.listRpcPersonLinksDrizzle()).some((l) => l.rpcUsername === "drz.user"));
      await rpc.deleteRpcPersonLinkDrizzle("drz.user");
      report("rpc-links", "delete", (await rpc.getRpcPersonLinkDrizzle("drz.user")) === undefined);
    });

    await section("slack-person-links", async () => {
      const slack = await import("../lib/db/repos/slack-person-links-drizzle");
      await slack.upsertSlackPersonLinkDrizzle("DRZ-U1", P1, U1);
      report("slack-person-links", "get", (await slack.getSlackPersonLinkDrizzle("DRZ-U1"))?.personId === P1);
      report("slack-person-links", "list", (await slack.listSlackPersonLinksDrizzle()).some((l) => l.slackUserId === "DRZ-U1"));
      await slack.deleteSlackPersonLinkDrizzle("DRZ-U1");
      report("slack-person-links", "delete", (await slack.getSlackPersonLinkDrizzle("DRZ-U1")) === undefined);
    });

    await section("slack-assign-state", async () => {
      const greet = await import("../lib/db/repos/slack-assign-state-drizzle");
      const first = await greet.recordAssignNotifiedDrizzle(P1, "2099-10-01");
      const second = await greet.recordAssignNotifiedDrizzle(P1, "2099-10-01");
      report("slack-assign-state", "first greets", first.greetedBefore === false && first.followupIndex === 0);
      report("slack-assign-state", "second follows up", second.greetedBefore === true && second.followupIndex === 0);
      await db.delete(schema.slackAssignGreeted).where(eq(schema.slackAssignGreeted.personId, P1));
    });

    // ---- final sweep: remove every probe row (FK-reverse order) ----
    await db.delete(schema.taskOpenEvents).where(eq(schema.taskOpenEvents.openedAt, "2099-07-11T10:00:00Z")).catch(() => undefined);
    await db.delete(schema.taskAssignments).where(eq(schema.taskAssignments.assignDate, "2099-07-10")).catch(() => undefined);
    await db.delete(schema.taskAssignments).where(eq(schema.taskAssignments.assignDate, "2099-07-11")).catch(() => undefined);
    await db.delete(schema.gapJustifications).where(eq(schema.gapJustifications.gapDate, "2099-07-02")).catch(() => undefined);
    await db.delete(schema.trackingEvaluations).where(eq(schema.trackingEvaluations.userId, U1)).catch(() => undefined);
    await db.delete(schema.trackingTasks).where(eq(schema.trackingTasks.userId, U1)).catch(() => undefined);
    await db.delete(schema.trackingRecords).where(eq(schema.trackingRecords.userId, U1)).catch(() => undefined);
    await db.delete(schema.attendance).where(eq(schema.attendance.userId, U1)).catch(() => undefined);
    await db.delete(schema.timeOff).where(eq(schema.timeOff.userId, U1)).catch(() => undefined);
    await db.delete(schema.notifications).where(eq(schema.notifications.recipientUserId, U1)).catch(() => undefined);
    await db.delete(schema.notificationPrefs).where(eq(schema.notificationPrefs.userId, U1)).catch(() => undefined);
    await db.delete(schema.taskBank).where(eq(schema.taskBank.createdBy, U1)).catch(() => undefined);
    await db.delete(schema.taskGroupMembers).where(inArray(schema.taskGroupMembers.personId, [P1, P2])).catch(() => undefined);
    await db.delete(schema.taskGroups).where(eq(schema.taskGroups.ownerUserId, U1)).catch(() => undefined);
    await db.delete(schema.boards).where(eq(schema.boards.userId, U1)).catch(() => undefined);
    await db.delete(schema.taskGoals).where(eq(schema.taskGoals.userId, U1)).catch(() => undefined);
    await db.delete(schema.tasks).where(eq(schema.tasks.id, T1)).catch(() => undefined);
    await db.delete(schema.members).where(inArray(schema.members.id, [M1, M2])).catch(() => undefined);
    await db.delete(schema.loginLogs).where(eq(schema.loginLogs.email, "drz@example.com")).catch(() => undefined);
    await db.delete(schema.loginLogs).where(eq(schema.loginLogs.email, "unknown-drz@example.com")).catch(() => undefined);
    await db.delete(schema.personMeetings).where(eq(schema.personMeetings.personId, P1)).catch(() => undefined);
    await db.delete(schema.peopleforceLeaves).where(eq(schema.peopleforceLeaves.id, "drz-pf-1")).catch(() => undefined);
    await db.delete(schema.peopleforceSyncMeta).where(eq(schema.peopleforceSyncMeta.key, "drz-probe-key")).catch(() => undefined);
    await db.delete(schema.rpcPersonLinks).where(eq(schema.rpcPersonLinks.createdBy, U1)).catch(() => undefined);
    await db.delete(schema.slackPersonLinks).where(eq(schema.slackPersonLinks.createdBy, U1)).catch(() => undefined);
    await db.delete(schema.users).where(inArray(schema.users.id, [U1, U2])).catch(() => undefined);
    await db.delete(schema.people).where(inArray(schema.people.id, [P1, P2])).catch(() => undefined);
    // Confirm no probe residue.
    const residue = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(inArray(schema.users.id, [U1, U2]));
    report("cleanup", "no probe residue", residue.length === 0);
  } catch (error) {
    console.error("VERIFY-DRIZZLE-REPOS RESULT: FAIL —", error instanceof Error ? error.message : error);
    await closeDrizzle().catch(() => undefined);
    process.exit(1);
  }
  await closeDrizzle();

  console.log(`VERIFY-DRIZZLE-REPOS RESULT: ${failed ? "FAIL" : "PASS"} — checks=${checks}`);
  process.exit(failed ? 1 : 0);
}

main();
