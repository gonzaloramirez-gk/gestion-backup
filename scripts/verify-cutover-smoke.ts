/**
 * Cutover smoke — exercises the *-switch facades against Supabase TEST with
 * DB_DRIVER=supabase, then cleans every probe row. Safe by construction: all
 * probe ids are prefixed "smk-cut-" and no global delete is issued.
 *
 * Covers the key rewired flows:
 *   1. login lookup by username (casing parity with libsql: case-sensitive),
 *      including the camelCase -> snake_case getUserByUsername normalization;
 *   2. members read/list/search + date-only joinedAt;
 *   3. people read/list;
 *   4. tasks read/list;
 *   5. idempotent notification write;
 *   6. initiatives normalization (Drizzle camelCase -> domain snake_case).
 *
 * Reads .env.local on its own; only env var NAMES appear in output.
 * Exit codes: 0 = PASS, 1 = FAIL, 2 = BLOCKED.
 */
import { readFileSync } from "node:fs";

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

function report(step: string, ok: boolean, detail = ""): void {
  checks += 1;
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} — ${step}${detail ? `: ${detail}` : ""}`);
}

const U1 = "smk-cut-user-1";
const USERNAME_MIXED = "SmkCutUser";
const M1_NAME = "Smk Cut Member";
const P1 = "smk.cut.person";
const NOTIF_KEY = "smk-cut-notif-1";
const SCHEMA_ID = "smk-cut-schema";

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED — missing SUPABASE_DB_URL or DATABASE_URL in .env.local");
    process.exit(2);
  }
  process.env.DB_DRIVER = "supabase";

  const { getDbDriver } = await import("../lib/db/driver");
  if (getDbDriver() !== "supabase") {
    console.error("BLOCKED — DB_DRIVER did not switch to supabase");
    process.exit(2);
  }

  const { getDrizzleDb, closeDrizzle } = await import("../lib/db/drizzle");
  const schema = await import("../lib/db/drizzle-schema");
  const { eq, like } = await import("drizzle-orm");  const db = getDrizzleDb();

  const users = await import("../lib/db/repos/users-switch");
  const members = await import("../lib/db/repos/members-switch");
  const people = await import("../lib/db/repos/people-switch");
  const tasks = await import("../lib/db/repos/tasks-switch");
  const notifs = await import("../lib/db/repos/notifications-switch");
  const initiatives = await import("../lib/db/repos/initiatives-switch");

  const now = new Date().toISOString();
  let memberId: string | null = null;
  let taskId: string | null = null;
  let notifId: string | null = null;

  try {
    // ---- 1. login lookup + normalization --------------------------------
    await users.insertUser({ id: U1, username: USERNAME_MIXED, passwordHash: "smk-hash" });
    const exact = await users.getUserByUsername(USERNAME_MIXED);
    report(
      "login exact casing finds the user (snake_case row)",
      exact?.id === U1 && exact.password_hash === "smk-hash" && typeof exact.created_at === "string",
      `id=${exact?.id} snakePassword=${exact?.password_hash === "smk-hash"}`,
    );
    const otherCase = await users.getUserByUsername(USERNAME_MIXED.toLowerCase());
    // libsql's users.ts uses `WHERE username = ?` on a BINARY-collated column,
    // so a different casing does NOT match there either (parity, not a gap).
    report("login different casing is NOT found (same as libsql)", otherCase === undefined);

    // ---- 2. members read/list/search ------------------------------------
    const member = await members.insertMember(U1, {
      name: M1_NAME, role: "smk-role", status: "active", joinedAt: "2099-12-01",
    });
    memberId = member.id;
    report("member insert returns camelCase domain shape", member.userId === U1 && member.name === M1_NAME);
    report("member joinedAt keeps the date-only calendar day", member.joinedAt === "2099-12-01", `joinedAt=${member.joinedAt}`);
    const list = await members.listMembers(U1);
    report("listMembers contains the probe", list.some((m) => m.id === memberId));
    const searchLower = await members.searchMembers(U1, "smk cut");
    report("searchMembers is case-insensitive (ilike parity)", searchLower.some((m) => m.id === memberId));

    // ---- 3. people read/list --------------------------------------------
    await db.insert(schema.people).values({
      id: P1, canonicalName: P1, displayName: "Smk Cut Person", createdAt: now,
    }).onConflictDoNothing();
    const person = await people.getPersonById(P1);
    report("getPersonById reads the probe", person?.displayName === "Smk Cut Person");
    const allPeople = await people.listPeople();
    report("listPeople contains the probe", allPeople.some((p) => p.id === P1));

    // ---- 4. tasks read --------------------------------------------------
    const task = await tasks.insertTask(U1, { title: "Smk Cut Task" });
    taskId = task.id;
    const readBack = await tasks.getTaskById(taskId);
    report("getTaskById reads the probe", readBack?.title === "Smk Cut Task" && readBack.createdBy === U1);
    const taskList = await tasks.listTasks();
    report("listTasks contains the probe", taskList.some((t) => t.id === taskId));

    // ---- 5. idempotent write --------------------------------------------
    const first = await notifs.insertIdempotent({
      recipientUserId: U1, recipientRole: null, type: "gap", severity: "info",
      metadata: { probe: true }, uniqueKey: NOTIF_KEY,
    });
    const second = await notifs.insertIdempotent({
      recipientUserId: U1, recipientRole: null, type: "gap", severity: "info",
      metadata: { probe: true }, uniqueKey: NOTIF_KEY,
    });
    report("idempotent write returns 1 then 0", first === 1 && second === 0, `first=${first} second=${second}`);
    const notifRow = await db.select({ id: schema.notifications.id }).from(schema.notifications)
      .where(eq(schema.notifications.uniqueKey, NOTIF_KEY));
    notifId = notifRow[0]?.id ?? null;

    // ---- 6. initiatives shape normalization -----------------------------
    await initiatives.upsertInitiative({ schemaId: SCHEMA_ID, name: "Smk Init" });
    const init = await initiatives.getInitiative(SCHEMA_ID);
    const snake = init !== undefined && "schema_id" in (init as Record<string, unknown>);
    report("getInitiative normalizes to snake_case", snake && init?.name === "Smk Init");
  } catch (error) {
    report("smoke run completed", false, error instanceof Error ? error.message : String(error));
  } finally {
    // ---- cleanup (probe rows only) --------------------------------------
    try {
      if (notifId !== null) await db.delete(schema.notifications).where(eq(schema.notifications.id, notifId));
      await db.delete(schema.notifications).where(eq(schema.notifications.uniqueKey, NOTIF_KEY));
      if (taskId) await db.delete(schema.tasks).where(eq(schema.tasks.id, taskId));
      if (memberId) await db.delete(schema.members).where(eq(schema.members.id, memberId));
      await db.delete(schema.initiativeDeliveries).where(eq(schema.initiativeDeliveries.schemaId, SCHEMA_ID));
      await db.delete(schema.initiatives).where(eq(schema.initiatives.schemaId, SCHEMA_ID));
      await db.delete(schema.people).where(eq(schema.people.id, P1));
      await db.delete(schema.users).where(eq(schema.users.id, U1));
      // Guard: nothing probe-prefixed must survive.
      const residue = await db.select({ id: schema.users.id }).from(schema.users).where(like(schema.users.id, "smk-cut-%"));
      report("cleanup leaves no probe user", residue.length === 0, JSON.stringify(residue));
    } catch (error) {
      report("cleanup", false, error instanceof Error ? error.message : String(error));
    }
    delete process.env.DB_DRIVER;
    await closeDrizzle();
  }

  console.log(`CUTOVER-SMOKE RESULT: ${failed ? "FAIL" : "PASS"} — checks=${checks}`);
  process.exit(failed ? 1 : 0);
}

void main();
