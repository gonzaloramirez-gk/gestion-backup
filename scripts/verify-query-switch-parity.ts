/**
 * Parity probe for the raw-SQL driver switch (lib/db/query-switch.ts).
 *
 * Seeds IDENTICAL probe fixtures into BOTH the local libsql database and the
 * Supabase TEST instance, then runs the libsql SQL variant and the Supabase SQL
 * variant of every raw query migrated off `@/lib/db/query`, and compares the
 * results (same columns, same values, same row order where ORDER BY exists).
 *
 * Every fixture id is prefixed `qsw-`/`qsw.` and is deleted at the end (and
 * before starting, in case a previous run aborted). Reads .env.local on its
 * own; only env var NAMES are ever referenced, never printed.
 *
 * Exit codes: 0 = all parity checks PASS, 1 = FAIL, 2 = BLOCKED (no config).
 */
import { readFileSync } from "node:fs";
import type { InValue } from "@libsql/client";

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

let checks = 0;
let failed = 0;

function report(name: string, ok: boolean, detail = ""): void {
  checks += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} — ${name}${detail ? `: ${detail}` : ""}`);
}

// ---------------------------------------------------------------------------
// Probe fixtures (dialect-neutral SQL, bound parameters only)
// ---------------------------------------------------------------------------

const NOW = "2099-03-01T00:00:00.000Z";
const U1 = "qsw-user-1";
const U2 = "qsw-user-2";
const P1 = "qsw.person.1";
const P2 = "qsw-person-2";
const M1 = "qsw-member-1";
const M2 = "qsw-member-2";
const BANK = "qsw-bank-1";
const TASK = "qsw-task-1";
const GROUP = "qsw-group-1";
const ATT = "qsw-att-1";
const ATT2 = "qsw-att-2";
const ASSIGN = "qsw-assign-1";
const SCHEMA = "qsw-schema-1";
const D1 = "2099-03-01";
const D2 = "2099-03-02";
const LO = "2099-03-01T00:00:00.000Z";
const HI = "2099-03-03T00:00:00.000Z";

type Stmt = { sql: string; args: InValue[] };

const SEED: Stmt[] = [
  {
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [U1, "QswUser", "qsw-hash", "supervisor", "QSW", NOW],
  },
  {
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [U2, "QswOther", "qsw-hash", "supervisor", "OTHER", NOW],
  },
  {
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email, picture) VALUES (?, ?, ?, ?, ?, ?)",
    args: [P1, "qsw.person.one", "Qsw Person One", NOW, "Qsw.Person@Example.com", "pic-one"],
  },
  {
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email, picture) VALUES (?, ?, ?, ?, ?, ?)",
    args: [P2, "qsw-person-two", "Qsw Person Two", NOW, "two@example.com", "pic-two"],
  },
  {
    sql: "INSERT INTO members (id, user_id, name, role, status, joined_at, next_checkin_at, person_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: [M1, U1, "Qsw Member One", "dev", "active", NOW, NOW, P1],
  },
  {
    sql: "INSERT INTO members (id, user_id, name, role, status, joined_at, next_checkin_at, person_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: [M2, U2, "Qsw Member Two", "dev", "active", NOW, NOW, P2],
  },
  {
    sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    args: [BANK, "Qsw Bank Task", "https://qsw.example", "shared", U1, NOW, NOW],
  },
  {
    sql: "INSERT INTO tasks (id, title, created_by, created_at, gap_threshold_seconds, sheet_url) VALUES (?, ?, ?, ?, ?, ?)",
    args: [TASK, "Qsw Task", U1, NOW, 300, "https://sheet.example/qsw"],
  },
  {
    sql: "INSERT INTO task_groups (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
    args: [GROUP, "Qsw Group", U1, NOW],
  },
  {
    sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: [ASSIGN, BANK, P1, D1, U1, "https://qsw.example/snap", NOW, 1],
  },
  {
    sql: "INSERT INTO attendance (id, user_id, member_id, date, marked_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [ATT, U1, M1, D1, "09:30", "2099-03-01T12:35:00.000Z"],
  },
  {
    sql: "INSERT INTO attendance (id, user_id, member_id, date, marked_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [ATT2, U2, M2, D1, "09:45", "2099-03-01T12:45:00.000Z"],
  },
  {
    sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, total_gap_seconds, coverage_start, coverage_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [TASK, M1, D1, "done", 4, 120, 60, "2099-03-01 09:05:00", "2099-03-01 17:30:00"],
  },
  {
    sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, total_gap_seconds, coverage_start, coverage_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [TASK, M1, D2, "done", 6, 90, 0, null, null],
  },
  {
    sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, total_gap_seconds, coverage_start, coverage_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [TASK, M2, D1, "done", 2, 200, 30, "2099-03-01 08:55:00", "2099-03-01 18:10:00"],
  },
  {
    sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, total_gap_seconds, coverage_start, coverage_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    args: [TASK, M1, D1, "not_found", 1, null, 0, null, null],
  },
  {
    sql: "INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
    args: [TASK, M1, D1, "done", "2099-03-01 09:05:00", "2099-03-01 10:00:00", 0],
  },
  {
    sql: "INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
    args: [TASK, M1, D1, "done", "2099-03-01 14:15:00", "2099-03-01 15:05:00", 1],
  },
  {
    sql: "INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
    args: [TASK, M2, D1, "done", "2099-03-01 08:55:00", "2099-03-01 09:40:00", 0],
  },
  {
    sql: "INSERT INTO login_logs (id, person_id, email, logged_in_at, ip, location, user_agent, matched) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: ["qsw-log-1", P1, "qsw1@example.com", "2099-03-01T12:30:00.000Z", "1.1.1.1", "Tandil", "ua-1", 1],
  },
  {
    sql: "INSERT INTO login_logs (id, person_id, email, logged_in_at, ip, location, user_agent, matched) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: ["qsw-log-2", P1, "qsw1@example.com", "2099-03-01T13:05:00.000Z", "1.1.1.2", "Tandil", "ua-2", 1],
  },
  {
    sql: "INSERT INTO login_logs (id, person_id, email, logged_in_at, ip, location, user_agent, matched) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: ["qsw-log-3", P1, "qsw1@example.com", "2099-03-02T12:10:00.000Z", "1.1.1.3", "Tandil", "ua-3", 1],
  },
  {
    sql: "INSERT INTO login_logs (id, person_id, email, logged_in_at, ip, location, user_agent, matched) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: ["qsw-log-4", P2, "qsw2@example.com", "2099-03-01T12:40:00.000Z", "2.2.2.2", "Capital", "ua-4", 1],
  },
  {
    sql: "INSERT INTO login_logs (id, person_id, email, logged_in_at, ip, location, user_agent, matched) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: ["qsw-log-5", null, "nobody@example.com", "2099-03-01T12:00:00.000Z", "3.3.3.3", null, null, 0],
  },
  {
    sql: "INSERT INTO initiatives (schema_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
    args: [SCHEMA, "Qsw Initiative", NOW, NOW],
  },
  {
    sql: "INSERT INTO initiative_deliveries (event_id, schema_id, task_id, rpc_username, submitted_at, art_date, duration_seconds, attempt_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: [101, SCHEMA, "rpc-task-a", "qsw.rpc", "2099-03-01T12:00:00.000Z", D1, 1200, 1],
  },
  {
    sql: "INSERT INTO initiative_deliveries (event_id, schema_id, task_id, rpc_username, submitted_at, art_date, duration_seconds, attempt_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: [102, SCHEMA, "rpc-task-b", "qsw.rpc", "2099-03-01T13:00:00.000Z", D1, 600, 1],
  },
];

const CLEANUP: string[] = [
  `DELETE FROM initiative_deliveries WHERE schema_id = '${SCHEMA}'`,
  `DELETE FROM initiatives WHERE schema_id = '${SCHEMA}'`,
  `DELETE FROM task_assignments WHERE id = '${ASSIGN}'`,
  `DELETE FROM task_daily_stats WHERE task_id = '${TASK}'`,
  `DELETE FROM task_sheet_rows WHERE task_id = '${TASK}'`,
  `DELETE FROM attendance WHERE id IN ('${ATT}', '${ATT2}')`,
  `DELETE FROM task_group_members WHERE group_id = '${GROUP}'`,
  `DELETE FROM task_groups WHERE id = '${GROUP}'`,
  `DELETE FROM tasks WHERE id = '${TASK}'`,
  `DELETE FROM task_bank WHERE id = '${BANK}'`,
  `DELETE FROM members WHERE id IN ('${M1}', '${M2}')`,
  `DELETE FROM login_logs WHERE id IN ('qsw-log-1', 'qsw-log-2', 'qsw-log-3', 'qsw-log-4', 'qsw-log-5')`,
  `DELETE FROM people WHERE id IN ('${P1}', '${P2}', 'qsw.person.3')`,
  `DELETE FROM users WHERE id IN ('${U1}', '${U2}')`,
];

// ---------------------------------------------------------------------------
// Query descriptors — libsql SQL vs Supabase SQL, exactly as migrated
// ---------------------------------------------------------------------------

type Desc = {
  name: string;
  libsql: string;
  supabase: string;
  args: InValue[];
  /** Row order is undefined (no ORDER BY) -> compare as sets. */
  unordered?: boolean;
};

const DESCRIPTORS: Desc[] = [
  {
    name: "A1 analytics daily series",
    libsql: `SELECT member_id, date, count, avg_elapsed_seconds, total_gap_seconds
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done'
     ORDER BY date ASC`,
    supabase: `SELECT member_id, date, count, avg_elapsed_seconds, total_gap_seconds
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done'
     ORDER BY date ASC`,
    args: [TASK],
  },
  {
    name: "A2 analytics hourly histogram",
    libsql: `SELECT member_id, date,
            CAST(substr(timestamp_start, 12, 2) AS INTEGER) AS hour,
            COUNT(*) AS starts
     FROM task_sheet_rows
     WHERE task_id = ? AND timestamp_start IS NOT NULL
     GROUP BY member_id, date, hour
     ORDER BY date ASC, hour ASC`,
    supabase: `SELECT member_id, date,
            CAST(substr(timestamp_start, 12, 2) AS INTEGER) AS hour,
            COUNT(*)::int AS starts
     FROM task_sheet_rows
     WHERE task_id = ? AND timestamp_start IS NOT NULL
     GROUP BY member_id, date, hour
     ORDER BY date ASC, hour ASC`,
    args: [TASK],
  },
  {
    name: "A3 analytics coverage avg",
    libsql: `SELECT member_id,
            AVG(CASE WHEN coverage_start IS NOT NULL
                     THEN CAST(substr(coverage_start, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_start, 15, 2) AS INTEGER) * 60
                     ELSE NULL END) AS start_sec,
            AVG(CASE WHEN coverage_end IS NOT NULL
                     THEN CAST(substr(coverage_end, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_end, 15, 2) AS INTEGER) * 60
                     ELSE NULL END) AS end_sec,
            COUNT(*) AS days
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL
     GROUP BY member_id
     ORDER BY member_id ASC`,
    supabase: `SELECT member_id,
            AVG(CASE WHEN coverage_start IS NOT NULL
                     THEN CAST(substr(coverage_start, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_start, 15, 2) AS INTEGER) * 60
                     ELSE NULL END)::float8 AS start_sec,
            AVG(CASE WHEN coverage_end IS NOT NULL
                     THEN CAST(substr(coverage_end, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_end, 15, 2) AS INTEGER) * 60
                     ELSE NULL END)::float8 AS end_sec,
            COUNT(*)::int AS days
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL
     GROUP BY member_id
     ORDER BY member_id ASC`,
    args: [TASK],
  },
  {
    name: "A4 analytics daily coverage",
    libsql: `SELECT member_id, date, coverage_start, coverage_end
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL
     ORDER BY date DESC, member_id ASC`,
    supabase: `SELECT member_id, date, coverage_start, coverage_end
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL
     ORDER BY date DESC, member_id ASC`,
    args: [TASK],
  },
  {
    name: "A5 analytics people names",
    libsql: `SELECT id, display_name FROM people WHERE id IN (?, ?)`,
    supabase: `SELECT id, display_name FROM people WHERE id IN (?, ?)`,
    args: [P1, P2],
    unordered: true,
  },
  {
    name: "AT1 attendance active members by person",
    libsql: "SELECT user_id, id FROM members WHERE person_id = ? AND status = 'active'",
    supabase: "SELECT user_id, id FROM members WHERE person_id = ? AND status = 'active'",
    args: [P1],
    unordered: true,
  },
  {
    name: "DT1 unassign lookup",
    libsql: "SELECT id, assigned_by FROM task_assignments WHERE id = ?",
    supabase: "SELECT id, assigned_by FROM task_assignments WHERE id = ?",
    args: [ASSIGN],
  },
  {
    name: "DT2 reorder lookup",
    libsql: "SELECT id, person_id, assign_date, assigned_by FROM task_assignments WHERE id = ?",
    supabase: "SELECT id, person_id, assign_date, assigned_by FROM task_assignments WHERE id = ?",
    args: [ASSIGN],
  },
  {
    name: "DT3 assignment row (*)",
    libsql: "SELECT * FROM task_assignments WHERE id = ?",
    supabase: "SELECT * FROM task_assignments WHERE id = ?",
    args: [ASSIGN],
  },
  {
    name: "P1 pm first logins",
    libsql: `SELECT l.person_id AS personId,
            p.display_name AS personName,
            p.picture AS picture,
            date(l.logged_in_at, '-11 hours') AS artDay,
            MIN(l.logged_in_at) AS firstLogin
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.person_id IS NOT NULL
       AND l.logged_in_at >= ? AND l.logged_in_at < ?
     GROUP BY l.person_id, artDay`,
    supabase: `SELECT l.person_id AS "personId",
            p.display_name AS "personName",
            p.picture AS "picture",
            to_char((l.logged_in_at - interval '11 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "artDay",
            MIN(l.logged_in_at) AS "firstLogin"
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.person_id IS NOT NULL
       AND l.logged_in_at >= ? AND l.logged_in_at < ?
     GROUP BY l.person_id, p.display_name, p.picture, "artDay"`,
    args: [LO, HI],
    unordered: true,
  },
  {
    name: "P2 pm location window",
    libsql: `SELECT person_id AS personId, logged_in_at AS loggedInAt, location, display_name AS personName, rn
     FROM (
       SELECT l.person_id, l.logged_in_at, l.location, p.display_name,
              ROW_NUMBER() OVER (PARTITION BY l.person_id ORDER BY l.logged_in_at DESC) AS rn
       FROM login_logs l
       LEFT JOIN people p ON p.id = l.person_id
       WHERE l.matched = 1 AND l.person_id IS NOT NULL
     )
     WHERE rn <= ?`,
    supabase: `SELECT person_id AS "personId", logged_in_at AS "loggedInAt", location, display_name AS "personName", rn
     FROM (
       SELECT l.person_id, l.logged_in_at, l.location, p.display_name,
              ROW_NUMBER() OVER (PARTITION BY l.person_id ORDER BY l.logged_in_at DESC)::int AS rn
       FROM login_logs l
       LEFT JOIN people p ON p.id = l.person_id
       WHERE l.matched = 1 AND l.person_id IS NOT NULL
     ) AS ranked
     WHERE rn <= ?`,
    args: [9],
    unordered: true,
  },
  {
    name: "P3 pm access rows",
    libsql: `SELECT l.id, l.person_id, l.email, l.logged_in_at, l.ip, l.location, l.user_agent, l.matched,
            p.display_name AS person_name, p.picture AS person_picture
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.logged_in_at >= ? AND l.logged_in_at < ?
     ORDER BY l.logged_in_at ASC
     LIMIT 2000`,
    supabase: `SELECT l.id, l.person_id, l.email, l.logged_in_at, l.ip, l.location, l.user_agent, l.matched,
            p.display_name AS person_name, p.picture AS person_picture
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.logged_in_at >= ? AND l.logged_in_at < ?
     ORDER BY l.logged_in_at ASC
     LIMIT 2000`,
    args: [LO, HI],
  },
  {
    name: "P4 pm count activos (celula)",
    libsql: `SELECT COUNT(*) AS n FROM members m
     JOIN users u ON u.id = m.user_id
     WHERE m.status = 'active' AND u.celula = ?`,
    supabase: `SELECT COUNT(*)::int AS n FROM members m
     JOIN users u ON u.id = m.user_id
     WHERE m.status = 'active' AND u.celula = ?`,
    args: ["QSW"],
  },
  {
    name: "P5 pm count presentes (celula)",
    libsql: `SELECT COUNT(DISTINCT a.member_id) AS n FROM attendance a
     JOIN users u ON u.id = a.user_id
     WHERE a.date = ? AND u.celula = ?`,
    supabase: `SELECT COUNT(DISTINCT a.member_id)::int AS n FROM attendance a
     JOIN users u ON u.id = a.user_id
     WHERE a.date = ? AND u.celula = ?`,
    args: [D1, "QSW"],
  },
  {
    name: "P6 pm gap stats",
    libsql: `SELECT tds.task_id AS taskId, tds.date AS date, tds.member_id AS memberId,
            tds.total_gap_seconds AS gapSeconds, tds.count AS doneCount,
            t.title, t.sheet_url AS sheetUrl, u.celula AS celula, cu.celula AS taskCelula
     FROM task_daily_stats tds
     JOIN tasks t ON t.id = tds.task_id
     LEFT JOIN members m ON m.id = tds.member_id
     LEFT JOIN users u ON u.id = m.user_id
     LEFT JOIN users cu ON cu.id = t.created_by
     WHERE tds.result = 'done' AND tds.date >= ? AND tds.date <= ?`,
    supabase: `SELECT tds.task_id AS "taskId", tds.date AS date, tds.member_id AS "memberId",
            tds.total_gap_seconds AS "gapSeconds", tds.count AS "doneCount",
            t.title, t.sheet_url AS "sheetUrl", u.celula AS celula, cu.celula AS "taskCelula"
     FROM task_daily_stats tds
     JOIN tasks t ON t.id = tds.task_id
     LEFT JOIN members m ON m.id = tds.member_id
     LEFT JOIN users u ON u.id = m.user_id
     LEFT JOIN users cu ON cu.id = t.created_by
     WHERE tds.result = 'done' AND tds.date >= ? AND tds.date <= ?`,
    args: [D1, D2],
    unordered: true,
  },
  {
    name: "P7 pm attendance distinct members",
    libsql: "SELECT DISTINCT member_id FROM attendance WHERE date = ?",
    supabase: "SELECT DISTINCT member_id FROM attendance WHERE date = ?",
    args: [D1],
    unordered: true,
  },
  {
    name: "S1 seguimiento username NOCASE",
    libsql: "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
    supabase: "SELECT * FROM users WHERE lower(username) = lower(?)",
    args: ["qswuser"],
  },
  {
    name: "S2 seguimiento people by lower(email)",
    libsql: `SELECT id, google_email FROM people WHERE LOWER(google_email) IN (?, ?)`,
    supabase: `SELECT id, google_email FROM people WHERE LOWER(google_email) IN (?, ?)`,
    args: ["qsw.person@example.com", "two@example.com"],
    unordered: true,
  },
  {
    name: "S3 seguimiento people by canonical",
    libsql: `SELECT id, canonical_name FROM people WHERE canonical_name IN (?)`,
    supabase: `SELECT id, canonical_name FROM people WHERE canonical_name IN (?)`,
    args: ["qsw.person.one"],
    unordered: true,
  },
  {
    name: "S4 seguimiento people basic",
    libsql: `SELECT id, display_name, google_email, picture FROM people WHERE id IN (?, ?)`,
    supabase: `SELECT id, display_name, google_email, picture FROM people WHERE id IN (?, ?)`,
    args: [P1, P2],
    unordered: true,
  },
  {
    name: "SS1 sync existing event ids",
    // int8 comes back as a STRING from raw SQL on Postgres (postgres.js keeps
    // int8 lossless) while SQLite returns a number; the typed Drizzle repos
    // convert with `bigint(..., { mode: "number" })`, but this probe compares
    // raw rows, so both sides are cast to text.
    libsql: "SELECT CAST(event_id AS TEXT) AS event_id FROM initiative_deliveries WHERE schema_id = ?",
    supabase: "SELECT event_id::text AS event_id FROM initiative_deliveries WHERE schema_id = ?",
    args: [SCHEMA],
    unordered: true,
  },
  {
    name: "TG1 task group duplicate check",
    libsql: "SELECT id FROM task_groups WHERE owner_user_id = ? AND name = ?",
    supabase: "SELECT id FROM task_groups WHERE owner_user_id = ? AND name = ?",
    args: [U1, "Qsw Group"],
  },
  {
    name: "TG2 task group rename duplicate",
    libsql: "SELECT id FROM task_groups WHERE owner_user_id = ? AND name = ? AND id != ?",
    supabase: "SELECT id FROM task_groups WHERE owner_user_id = ? AND name = ? AND id != ?",
    args: [U1, "Qsw Group", GROUP],
  },
  {
    name: "DA1 member email person lookup",
    libsql: "SELECT * FROM people WHERE id = ?",
    supabase: "SELECT * FROM people WHERE id = ?",
    args: [P1],
  },
  {
    name: "DA3 pm day members",
    libsql: "SELECT m.id, m.name FROM members m WHERE m.person_id = ?",
    supabase: "SELECT m.id, m.name FROM members m WHERE m.person_id = ?",
    args: [P1],
    unordered: true,
  },
  {
    name: "DA4 pm day attendance",
    libsql: "SELECT member_id, marked_at FROM attendance WHERE date = ? AND member_id IN (?, ?) ORDER BY created_at ASC",
    supabase: "SELECT member_id, marked_at FROM attendance WHERE date = ? AND member_id IN (?, ?) ORDER BY created_at ASC",
    args: [D1, M1, M2],
  },
  {
    name: "DA5 pm day person name",
    libsql: "SELECT display_name FROM people WHERE id = ?",
    supabase: "SELECT display_name FROM people WHERE id = ?",
    args: [P1],
  },
  {
    name: "DA6 pm day access logs",
    libsql: `SELECT logged_in_at, location, ip, matched FROM login_logs
       WHERE person_id = ? AND logged_in_at >= ? AND logged_in_at < ?
       ORDER BY logged_in_at ASC`,
    supabase: `SELECT logged_in_at, location, ip, matched FROM login_logs
       WHERE person_id = ? AND logged_in_at >= ? AND logged_in_at < ?
       ORDER BY logged_in_at ASC`,
    args: [P1, "2099-03-01T11:00:00.000Z", "2099-03-02T11:00:00.000Z"],
  },
  {
    name: "GJ1 gap owner by member id",
    libsql: `SELECT m.user_id AS userId, u.celula AS celula
     FROM members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.id = ?`,
    supabase: `SELECT m.user_id AS "userId", u.celula AS celula
     FROM members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.id = ?`,
    args: [M1],
  },
  {
    name: "GJ2 gap owner by person id",
    libsql: `SELECT m.user_id AS userId, u.celula AS celula
     FROM members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.person_id = ?`,
    supabase: `SELECT m.user_id AS "userId", u.celula AS celula
     FROM members m
     LEFT JOIN users u ON u.id = m.user_id
     WHERE m.person_id = ?`,
    args: [P1],
    unordered: true,
  },
  {
    name: "PC1 pm-core task threshold",
    libsql: "SELECT gap_threshold_seconds AS threshold FROM tasks WHERE id = ?",
    supabase: "SELECT gap_threshold_seconds AS threshold FROM tasks WHERE id = ?",
    args: [TASK],
  },
];

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function canonicalize(rows: unknown[], unordered: boolean): string {
  const mapped = rows.map((row) => {
    const r = row as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(r).sort()) out[key] = r[key];
    return out;
  });
  if (unordered) {
    mapped.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return JSON.stringify(mapped);
}

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED — missing SUPABASE_DB_URL or DATABASE_URL in .env.local");
    process.exit(2);
  }

  const libsql = await import("../lib/db/query");
  const pg = await import("../lib/db/postgres-raw");
  const qsw = await import("../lib/db/query-switch");
  const { closeDrizzle } = await import("../lib/db/drizzle");

  const seedLibsql = async (): Promise<void> => {
    for (const stmt of SEED) await libsql.mutate(stmt.sql, stmt.args);
  };
  const seedSupabase = async (): Promise<void> => {
    for (const stmt of SEED) await pg.runRawMutate(stmt.sql, stmt.args);
  };
  const cleanLibsql = async (): Promise<void> => {
    for (const stmt of CLEANUP) await libsql.mutate(stmt, []);
  };
  const cleanSupabase = async (): Promise<void> => {
    for (const stmt of CLEANUP) await pg.runRawMutate(stmt, []);
  };

  try {
    // Clean any leftovers from an aborted previous run, then seed both DBs.
    await cleanLibsql();
    await cleanSupabase();
    await seedLibsql();
    await seedSupabase();
    report("fixtures seeded in libsql + supabase", true);

    for (const desc of DESCRIPTORS) {
      const liteRows = await libsql.query<Record<string, unknown>>(desc.libsql, desc.args);
      const supaRows = await pg.runRaw<Record<string, unknown>>(desc.supabase, desc.args as InValue[]);
      const lite = canonicalize(liteRows, desc.unordered ?? false);
      const supa = canonicalize(supaRows, desc.unordered ?? false);
      report(desc.name, lite === supa, lite === supa ? `rows=${liteRows.length}` : `\n    libsql=${lite}\n    supabase=${supa}`);
    }

    // Driver-switch routing: the facade must select the same SQL per driver.
    const routeDesc = DESCRIPTORS.find((d) => d.name.startsWith("P6"))!;
    process.env.DB_DRIVER = "libsql";
    const viaSwitchLite = canonicalize(await qsw.query<Record<string, unknown>>(
      { libsql: routeDesc.libsql, supabase: routeDesc.supabase }, routeDesc.args), true);
    process.env.DB_DRIVER = "supabase";
    const viaSwitchSupa = canonicalize(await qsw.query<Record<string, unknown>>(
      { libsql: routeDesc.libsql, supabase: routeDesc.supabase }, routeDesc.args), true);
    delete process.env.DB_DRIVER;
    report("query-switch routes libsql to libsql", viaSwitchLite === canonicalize(
      await libsql.query(routeDesc.libsql, routeDesc.args), true));
    report("query-switch routes supabase to postgres", viaSwitchSupa === canonicalize(
      await pg.runRaw(routeDesc.supabase, routeDesc.args), true));

    // Mutating parity: INSERT ... ON CONFLICT DO NOTHING (guardias).
    const insertPerson = "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (canonical_name) DO NOTHING";
    const insertArgs: InValue[] = ["qsw.person.3", "qsw.person.three", "Qsw Person Three", NOW];
    const lIns1 = await libsql.mutate(insertPerson, insertArgs);
    const lIns2 = await libsql.mutate(insertPerson, insertArgs);
    const sIns1 = await pg.runRawMutate(insertPerson, insertArgs);
    const sIns2 = await pg.runRawMutate(insertPerson, insertArgs);
    report("G1/G2 insert on-conflict affected parity", lIns1 === sIns1 && lIns2 === sIns2,
      `libsql=[${lIns1},${lIns2}] supabase=[${sIns1},${sIns2}]`);

    // Mutating parity: UPDATE people SET google_email (daily-tasks action).
    const updatePerson = "UPDATE people SET google_email = ? WHERE id = ?";
    const updateArgs: InValue[] = ["qsw.updated@example.com", P1];
    const lUpd = await libsql.mutate(updatePerson, updateArgs);
    const sUpd = await pg.runRawMutate(updatePerson, updateArgs);
    const lRow = await libsql.query<{ google_email: string }>("SELECT google_email FROM people WHERE id = ?", [P1]);
    const sRow = await pg.runRaw<{ google_email: string }>("SELECT google_email FROM people WHERE id = ?", [P1]);
    report("DA2 update affected + value parity", lUpd === sUpd && lRow[0]?.google_email === sRow[0]?.google_email,
      `libsql=[${lUpd},${lRow[0]?.google_email}] supabase=[${sUpd},${sRow[0]?.google_email}]`);
  } catch (error) {
    report("probe run completed", false, error instanceof Error ? `${error.message}` : String(error));
  } finally {
    try {
      await cleanLibsql();
      await cleanSupabase();
      // Exhaustive residue sweep: every table touched by a fixture must be
      // empty for the probe scope in BOTH databases.
      const RESIDUE_SQL = [
        `SELECT COUNT(*) AS n FROM users WHERE id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM people WHERE id LIKE 'qsw%'`,
        `SELECT COUNT(*) AS n FROM members WHERE id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM task_bank WHERE id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM tasks WHERE id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM task_groups WHERE id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM attendance WHERE id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM task_daily_stats WHERE task_id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM task_sheet_rows WHERE task_id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM task_assignments WHERE id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM login_logs WHERE id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM initiatives WHERE schema_id LIKE 'qsw-%'`,
        `SELECT COUNT(*) AS n FROM initiative_deliveries WHERE schema_id LIKE 'qsw-%'`,
      ];
      let residueLite = 0;
      let residueSupa = 0;
      for (const sqlText of RESIDUE_SQL) {
        const [l] = await libsql.query<{ n: number }>(sqlText, []);
        const [s] = await pg.runRaw<{ n: number }>(sqlText, []);
        residueLite += Number(l?.n ?? 0);
        residueSupa += Number(s?.n ?? 0);
      }
      report("cleanup leaves no probe rows (all tables)", residueLite === 0 && residueSupa === 0,
        `libsql=${residueLite} supabase=${residueSupa}`);
    } catch (error) {
      report("cleanup", false, error instanceof Error ? error.message : String(error));
    }
    await closeDrizzle();
  }

  console.log(`QUERY-SWITCH-PARITY RESULT: ${failed === 0 ? "PASS" : "FAIL"} — checks=${checks} failed=${failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

void main();
