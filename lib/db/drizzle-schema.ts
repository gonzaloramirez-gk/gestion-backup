/**
 * Postgres (Supabase) schema in Drizzle — full mirror of the SQLite world:
 * every table from lib/db/migrations/*.sql plus the runner bookkeeping
 * (schema_migrations / seed_runs), typed against lib/db/schema.ts shapes.
 *
 * Translation rules (SQLite -> Postgres), reusing the validated slices 01/02:
 * - TEXT natural keys (ids, KV keys) map 1:1 to text.
 * - INTEGER PRIMARY KEY AUTOINCREMENT (task_sheet_rows.id) becomes
 *   GENERATED ALWAYS AS IDENTITY.
 * - Pure YYYY-MM-DD date TEXT becomes DATE (mode "string" keeps the TS
 *   shape as string, serialized back as YYYY-MM-DD).
 * - ISO datetime TEXT becomes TIMESTAMPTZ (mode "string").
 * - Wall-clock fragments ("HH:MM" marks, coverage windows, sheet
 *   timestamps) stay TEXT — their shapes are not real dates.
 * - COLLATE NOCASE becomes LOWER(col) at query time (no CITEXT extension
 *   required), so those columns carry functional `lower(col)` indexes instead
 *   of plain btrees (a plain btree cannot serve lower()). See the NOCASE
 *   parity section of scripts/supabase-slice-04.sql.
 * - INTEGER 0/1 flags (matched, conflict, is_on_duty, official,
 *   email_verified, fun_fact_attempted) stay INTEGER to preserve the exact
 *   number semantics of lib/db/schema.ts.
 * - INSERT OR IGNORE maps to onConflictDoNothing, ON CONFLICT DO UPDATE
 *   maps to onConflictDoUpdate (repo layer, not schema).
 *
 * NAMESPACE: every table lives in the `tracker` Postgres schema, never in
 * `public`. Two independent reasons, both load-bearing:
 * 1. The host platform already owns `public.initiatives` (see the project
 *    decision record). Emitting tracker tables into `public` would collide.
 * 2. Postgres resolves an UNQUALIFIED table name through `search_path`, and
 *    ~63 call sites in lib/services, lib/actions, lib/domain and
 *    lib/db/repos issue raw SQL with bare table names (the `sql` templates and
 *    the 66 `supabase:` dialect variants in lib/db/query-switch.ts). Drizzle
 *    emits `"tracker"."x"`; raw SQL emits `x`. They only agree if the session
 *    `search_path` starts with `tracker`, which lib/db/drizzle.ts pins in the
 *    startup packet (not a session SET, which the transaction-mode pooler
 *    discards between transactions). tests/sql-namespace-boundaries.test.ts is
 *    the tripwire that keeps the two halves in lockstep.
 *
 * libsql (lib/db/query.ts + lib/db/repos/*) stays the live path.
 * Nothing here is read by production code yet.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * The `tracker` Postgres schema. Declared once here and used as
 * `tracker.table("name", {...})` for every table below, so the namespace
 * cannot drift table by table.
 *
 * Exported because drizzle-kit resolves schema names from the schema file, and
 * because the connection layer needs the same name for the `search_path`
 * startup parameter (lib/db/drizzle.ts) — one string, two consumers, no
 * possibility of the two disagreeing.
 *
 * Postgres forbids declaring `public` through `pgSchema()` (it is the default
 * schema and is always in `search_path` implicitly), which is exactly the
 * guarantee wanted here: tracker tables cannot silently land in `public`.
 */
export const tracker = pgSchema("Gestion_supervisores");

// ---------------------------------------------------------------------------
// Identity & tenancy
// ---------------------------------------------------------------------------

// users: login accounts (migrations 011 + 013_pm_roles + 055 slack_email).
// slack_email is intentionally NOT unique: test instances may share one
// Slack account; the env layer dedupes by resolved Slack user id.
export const users = tracker.table("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull().default("supervisor"),
  celula: text("celula"),
  slackEmail: text("slack_email"),
  /** Identity in the platform's `auth_custom.profiles` (2026-11-26). */
  profileId: uuid("profile_id"),
  /** Transition override until the platform owns the role for everyone. */
  roleOverride: text("role_override"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
}, (t) => [
  // Parity with SQLite migration 013_pm_roles.sql.
  index("idx_users_role").on(t.role),
  // COLLATE NOCASE parity: seguimiento.ts does a case-insensitive username
  // lookup and users.ts orders by username NOCASE; people.ts orders cells by
  // celula NOCASE. The UNIQUE(username) btree is case-sensitive, so these
  // functional indexes are the access path for the lower() queries.
  index("idx_users_username_lower").on(sql`lower(${t.username})`),
  index("idx_users_celula_lower").on(sql`lower(${t.celula})`),
  uniqueIndex("idx_users_profile_id").on(t.profileId),
]);

// people: global person identity, nullable Google identity (028) and
// encrypted Calendar link columns (036).
export const people = tracker.table(
  "people",
  {
    id: text("id").primaryKey(),
    canonicalName: text("canonical_name").notNull().unique(),
    displayName: text("display_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    googleSub: text("google_sub"),
    googleEmail: text("google_email"),
    emailVerified: integer("email_verified"),
    givenName: text("given_name"),
    familyName: text("family_name"),
    picture: text("picture"),
    hd: text("hd"),
    locale: text("locale"),
    googleRefreshToken: text("google_refresh_token"),
    googleCalendarLinkedAt: timestamp("google_calendar_linked_at", {
      withTimezone: true,
      mode: "string",
    }),
    /** Identity in the platform's `auth_custom.profiles` (2026-11-26). */
    profileId: uuid("profile_id"),
  },
  (t) => [
    index("idx_people_canonical").on(t.canonicalName),
    uniqueIndex("idx_people_google_sub").on(t.googleSub),
    uniqueIndex("idx_people_google_email").on(t.googleEmail),
    uniqueIndex("idx_people_profile_id").on(t.profileId),
    // COLLATE NOCASE parity: people.ts matches google_email NOCASE (the UNIQUE
    // above is case-sensitive and cannot serve lower()) and orders by
    // display_name NOCASE.
    index("idx_people_google_email_lower").on(sql`lower(${t.googleEmail})`),
    index("idx_people_display_name_lower").on(sql`lower(${t.displayName})`),
  ],
);

// members: person-in-cell unit (001 + 011 user_id + 027 person_id).
// At most one member per (person, celula-owner): partial UNIQUE mirrors the
// SQLite partial index (NULL person_id = same-cell homonym, manual fix).
export const members = tracker.table(
  "members",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().default("user-admin"),
    name: text("name").notNull(),
    role: text("role").notNull().default(""),
    displayColor: text("display_color").notNull().default("#0a84ff"),
    status: text("status")
      .notNull()
      .default("active"),
    joinedAt: timestamp("joined_at", { withTimezone: true, mode: "string" }).notNull(),
    notes: text("notes"),
    checkinFreqDays: integer("checkin_freq_days").notNull().default(30),
    lastCheckinAt: timestamp("last_checkin_at", { withTimezone: true, mode: "string" }),
    nextCheckinAt: timestamp("next_checkin_at", { withTimezone: true, mode: "string" }).notNull(),
    personId: text("person_id").references(() => people.id),
  },
  (t) => [
    check("members_status_check", sql`status IN ('active', 'recess')`),
    check("members_checkin_freq_check", sql`checkin_freq_days > 0`),
    index("idx_members_next_checkin").on(t.nextCheckinAt),
    // 004_member_crud.sql created both as COLLATE NOCASE; the Postgres
    // equivalent is lower(), so these are functional indexes (same names).
    index("idx_members_name").on(sql`lower(${t.name})`),
    index("idx_members_role").on(sql`lower(${t.role})`),
    index("idx_members_user").on(t.userId),
    index("idx_members_person_id").on(t.personId),
    uniqueIndex("idx_members_person_celula")
      .on(t.personId, t.userId)
      .where(sql`person_id IS NOT NULL`),
  ],
);

// ---------------------------------------------------------------------------
// Tasks (sheet-synced initiatives)
// ---------------------------------------------------------------------------

// tasks: informational tasks, sheet-linked (015), sync freshness (016/017),
// per-task gap threshold (029), column map + archive flag (048),
// CSV hash short-circuit (070). created_by is audit-only since 027.
export const tasks = tracker.table(
  "tasks",
  {
    id: text("id").primaryKey(),
    createdBy: text("created_by").notNull().default("user-admin"),
    title: text("title").notNull(),
    description: text("description"),
    priority: text("priority").notNull().default("medium"),
    status: text("status").notNull().default("queued"),
    dueDate: date("due_date", { mode: "string" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
    sheetUrl: text("sheet_url"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true, mode: "string" }),
    lastSyncError: text("last_sync_error"),
    gapThresholdSeconds: integer("gap_threshold_seconds").notNull().default(120),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "string" }),
    sheetColumnMap: text("sheet_column_map"),
    sheetCsvHash: text("sheet_csv_hash"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    // Per-task max tolerable inactivity (081). gap_threshold_seconds is
    // DEPRECATED as of 081/072 — it is no longer read as the base of the gap
    // model, but it is NOT dropped: the 072 derived payload stores it as part
    // of its seal. NOT NULL DEFAULT 120 is a DDL backstop only; the form/action
    // always sets it explicitly.
    maxGapToleranceSeconds: integer("max_gap_tolerance_seconds").notNull().default(120),
    // Semantic data version (091): moves only when sheet inputs/results change,
    // NOT on every operational sync like last_synced_at.
    sheetContentVersion: integer("sheet_content_version").notNull().default(0),
  },
  (t) => [
    check("tasks_priority_check", sql`priority IN ('low', 'medium', 'high')`),
    check("tasks_status_check", sql`status IN ('queued', 'in-progress', 'done')`),
    index("idx_tasks_due").on(t.dueDate),
    index("idx_tasks_created_by").on(t.createdBy),
    index("idx_tasks_completed").on(t.createdBy, t.completedAt),
  ],
);

// task_sheet_members: member -> sheet username mapping per task (015).
export const taskSheetMembers = tracker.table(
  "task_sheet_members",
  {
    taskId: text("task_id").notNull(),
    memberId: text("member_id").notNull(),
    sheetUser: text("sheet_user").notNull(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.memberId] })],
);

// task_daily_stats: accumulated per-day counts per (task, member, date,
// result) (014/015) + elapsed metrics (018) + gap metrics (020) + gap
// windows JSON for the PM dialog (040).
export const taskDailyStats = tracker.table(
  "task_daily_stats",
  {
    taskId: text("task_id").notNull(),
    memberId: text("member_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    result: text("result").notNull(),
    count: integer("count").notNull(),
    avgElapsedSeconds: integer("avg_elapsed_seconds"),
    minElapsedSeconds: integer("min_elapsed_seconds"),
    maxElapsedSeconds: integer("max_elapsed_seconds"),
    // Nullable in SQLite (ALTER TABLE ADD COLUMN ... DEFAULT 0 does not
    // imply NOT NULL): keep the default but not the NOT NULL constraint.
    rowsWithElapsed: integer("rows_with_elapsed").default(0),
    totalGapSeconds: integer("total_gap_seconds").default(0),
    maxGapSeconds: integer("max_gap_seconds").default(0),
    gapCount: integer("gap_count").default(0),
    coverageStart: text("coverage_start"),
    coverageEnd: text("coverage_end"),
    gapWindowsJson: text("gap_windows_json"),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.memberId, t.date, t.result] }),
    index("idx_task_stats_period").on(t.taskId, t.memberId, t.date),
    index("idx_task_daily_stats_result_date").on(t.result, t.date),
  ],
);

// task_sheet_rows: immutable per-row import log (019/030) + per-row
// decisions (024) + origin product id for source-dedupe (057).
//
// DECISION (id): SQLite's `INTEGER PRIMARY KEY AUTOINCREMENT` becomes
// `GENERATED ALWAYS AS IDENTITY`, so migrated ids are NOT the SQLite rowids.
// Accepted as-is: no migration declares an FK on task_sheet_rows.id and no
// app code persists or compares the value (the only reader is
// scripts/remediate-dup-rows.ts, which uses MIN(id) purely as an intra-DB
// tiebreaker). The identity that matters for correctness lives in
// idx_sheet_rows_dedup / idx_sheet_rows_unique, not in the surrogate key.
export const taskSheetRows = tracker.table(
  "task_sheet_rows",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    taskId: text("task_id").notNull(),
    memberId: text("member_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    result: text("result").notNull(),
    timestampStart: text("timestamp_start"),
    timestampEnd: text("timestamp_end"),
    elapsedSeconds: integer("elapsed_seconds"),
    sortOrder: integer("sort_order").notNull(),
    detailJson: text("detail_json"),
    offeringAttValorDecision: text("offering_att_valor_decision"),
    rivalAttValorDecision: text("rival_att_valor_decision"),
    productId: text("product_id"),
  },
  (t) => [
    uniqueIndex("idx_sheet_rows_dedup").on(t.taskId, t.memberId, t.date, t.sortOrder),
    uniqueIndex("idx_sheet_rows_unique").on(t.taskId, t.memberId, t.date, t.result, t.sortOrder),
    // Superset of 030's (task_id, date): 071's `CREATE INDEX IF NOT EXISTS
    // ... (task_id, date, member_id, sort_order)` was a no-op wherever 030 had
    // already run, but the Postgres push landed the 4-column version. The
    // leading (task_id, date) still serves every seek from the recompute /
    // overview queries, so nothing regresses; the extra trailing columns only
    // add the ordered-by-member_id benefit.
    index("idx_sheet_rows_task_date").on(t.taskId, t.date, t.memberId, t.sortOrder),
    index("idx_sheet_rows_date_member").on(t.date, t.memberId),
  ],
);

// task_day_first_rows: first timestamped row per (task, member, date),
// upsert-only so day-start survives sheet deletions (026).
export const taskDayFirstRows = tracker.table(
  "task_day_first_rows",
  {
    taskId: text("task_id").notNull(),
    memberId: text("member_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    timestampStart: text("timestamp_start").notNull(),
    timestampEnd: text("timestamp_end").notNull(),
    elapsedSeconds: integer("elapsed_seconds"),
    result: text("result").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.memberId, t.date] }),
    index("idx_task_day_first_rows_task_date").on(t.taskId, t.date),
  ],
);

// task_sheet_derived: recalculable per-task render payload (072) — one row
// per task, written by the sync writer, read by the detail view.
export const taskSheetDerived = tracker.table("task_sheet_derived", {
  taskId: text("task_id").primaryKey(),
  payload: text("payload").notNull(),
  gapThresholdSeconds: integer("gap_threshold_seconds").notNull(),
  computedAt: timestamp("computed_at", { withTimezone: true, mode: "string" }).notNull(),
});

// task_hourly_starts: precomputed per-hour "starts" histogram (075).
//
// /analytics' rhythm-by-hour series used to GROUP BY task_sheet_rows, which on
// M6 scans ~109k rows per view. This materializes COUNT(*) per (task, member,
// date, hour) so the read is a small PK seek over ~10k aggregate rows. The
// value comes from ONE expression shared by the backfill, the write-path
// maintenance (recomputeHourlyStartsForDates) and the raw baseline it replaces.
export const taskHourlyStarts = tracker.table(
  "task_hourly_starts",
  {
    taskId: text("task_id").notNull(),
    memberId: text("member_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    hour: integer("hour").notNull(),
    starts: integer("starts").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.memberId, t.date, t.hour] }),
    // 086: the worker's DELETE is `WHERE task_id = ? AND date IN (...)`. With
    // only the PK the planner seeks task_id and then scans every
    // (member_id, date, hour) of that task to match the date (~6.700 rows read
    // to delete ~101). This composite index jumps straight to the target rows.
    index("idx_task_hourly_starts_task_date").on(t.taskId, t.date),
  ],
);

// task_goals: sheet goals with member filter (021) and snapshot period (023).
export const taskGoals = tracker.table(
  "task_goals",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    taskId: text("task_id").notNull(),
    name: text("name").notNull(),
    target: integer("target").notNull(),
    type: text("type").notNull(),
    status: text("status").notNull().default("active"),
    // Nullable in SQLite (021: ADD COLUMN member_ids TEXT DEFAULT '[]').
    memberIds: text("member_ids").default("[]"),
    startDate: date("start_date", { mode: "string" }),
    endDate: date("end_date", { mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check("task_goals_target_check", sql`target > 0`),
    check("task_goals_type_check", sql`type IN ('daily', 'weekly', 'monthly')`),
    check("task_goals_status_check", sql`status IN ('active', 'archived')`),
    index("idx_sheet_goals_user").on(t.userId),
  ],
);

// ---------------------------------------------------------------------------
// Legacy tracking tables (kept: migrations still create them)
// ---------------------------------------------------------------------------

// task_progress: pre-tracking progress entries (001/002/011, unused by app).
// feedback: migrated into tracking_records by 005 (kept for history).
export const feedback = tracker.table(
  "feedback",
  {
    id: text("id").primaryKey(),
    memberId: text("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    rating: integer("rating").notNull(),
    content: text("content").notNull(),
    category: text("category").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    createdSequence: integer("created_sequence"),
    userId: text("user_id"),
  },
  (t) => [
    check("feedback_rating_check", sql`rating >= 1 AND rating <= 5`),
    check("feedback_category_check", sql`category IN ('praise', 'coaching', 'concern')`),
    index("idx_feedback_member_date").on(t.memberId, t.createdAt),
    index("idx_feedback_created_order").on(t.memberId, t.createdAt, t.createdSequence),
  ],
);

// snippets: reusable supervisor replies (001/002/003/011).
export const snippets = tracker.table(
  "snippets",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    description: text("description"),
    content: text("content").notNull(),
    usageCount: integer("usage_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    createdSequence: integer("created_sequence"),
    lastUsedSequence: integer("last_used_sequence"),
    userId: text("user_id"),
  },
  (t) => [
    index("idx_snippets_title").on(t.title),
    index("idx_snippets_created_order").on(t.createdAt, t.createdSequence),
    index("idx_snippets_usage_order").on(t.lastUsedAt, t.lastUsedSequence),
  ],
);

// check_ins: legacy member check-ins (001/011, kept).
export const checkIns = tracker.table(
  "check_ins",
  {
    id: text("id").primaryKey(),
    memberId: text("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    checkinDate: date("checkin_date", { mode: "string" }).notNull(),
    semaphore: text("semaphore"),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    userId: text("user_id"),
  },
  (t) => [
    check("check_ins_semaphore_check", sql`semaphore IN ('green', 'yellow', 'red')`),
    index("idx_checkins_member_date").on(t.memberId, t.checkinDate),
  ],
);

// ---------------------------------------------------------------------------
// Tracking (follow-up records)
// ---------------------------------------------------------------------------

// tracking_records: core follow-up entries (005, rating nullable since 009,
// status dropped in 010, tenant column since 011).
export const trackingRecords = tracker.table(
  "tracking_records",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().default("user-admin"),
    memberId: text("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    rating: integer("rating"),
    contentHtml: text("content_html").notNull(),
    recordDate: date("record_date", { mode: "string" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    createdSequence: integer("created_sequence").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    check(
      "tracking_records_rating_check",
      sql`rating IS NULL OR (rating >= 1 AND rating <= 5)`,
    ),
    index("idx_tracking_member_order").on(t.memberId, t.recordDate, t.createdAt, t.createdSequence),
    index("idx_tracking_record_date").on(t.recordDate),
    index("idx_tracking_user").on(t.userId),
  ],
);

// tracking_tasks: tasks linked to a record (005/011).
export const trackingTasks = tracker.table(
  "tracking_tasks",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().default("user-admin"),
    recordId: text("record_id")
      .notNull()
      .references(() => trackingRecords.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    progress: integer("progress").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check("tracking_tasks_progress_check", sql`progress >= 0 AND progress <= 100`),
    index("idx_tracking_tasks_record").on(t.recordId),
    index("idx_tracking_tasks_user").on(t.userId),
  ],
);

// tracking_evaluations: per-area snapshots, at most one row per
// (record, area) (008/011).
export const trackingEvaluations = tracker.table(
  "tracking_evaluations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().default("user-admin"),
    recordId: text("record_id")
      .notNull()
      .references(() => trackingRecords.id, { onDelete: "cascade" }),
    areaId: text("area_id").notNull(),
    score: integer("score").notNull(),
    maxScore: integer("max_score").notNull().default(5),
    weight: integer("weight").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check(
      "tracking_evaluations_area_check",
      sql`area_id IN ('compliance', 'quality', 'communication', 'proactivity', 'teamwork', 'attitude')`,
    ),
    check("tracking_evaluations_score_check", sql`score >= 1 AND score <= 5`),
    check("tracking_evaluations_max_score_check", sql`max_score >= 1`),
    check("tracking_evaluations_weight_check", sql`weight >= 1`),
    unique("tracking_evaluations_record_area_unique").on(t.recordId, t.areaId),
    index("idx_tracking_evaluations_record").on(t.recordId),
    index("idx_tracking_evals_user").on(t.userId),
  ],
);

// ---------------------------------------------------------------------------
// Attendance & time off
// ---------------------------------------------------------------------------

// attendance: one row per (member, day); marked_at is wall-clock "HH:MM"
// text (007), never a real timestamp.
export const attendance = tracker.table(
  "attendance",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().default("user-admin"),
    memberId: text("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    date: date("date", { mode: "string" }).notNull(),
    markedAt: text("marked_at"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    unique("attendance_member_date_unique").on(t.memberId, t.date),
    index("idx_attendance_date").on(t.date),
    index("idx_attendance_user").on(t.userId),
  ],
);

// attendance_justifications: absence/late justification, ONE row per
// (member, date, kind) active. Motive/type immutable: voiding flips status and
// re-justifying inserts a NEW row (109/110/111). No FK on member_id on purpose:
// the SQLite DDL has none and the member may be written from another tenant.
// `lookup` is by (member, date, kind) - NOT user_id - because the supervisor
// panel and the PM card resolve to the same member.
export const attendanceJustifications = tracker.table(
  "attendance_justifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    memberId: text("member_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    kind: text("kind").notNull().default("absence"),
    // NULL on `late`: the late arrival only carries free text (111).
    justificationType: text("justification_type"),
    motive: text("motive").notNull(),
    authorUserId: text("author_user_id").notNull(),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    voidedAt: timestamp("voided_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    check("attendance_justifications_kind_check", sql`kind IN ('absence', 'late')`),
    check("attendance_justifications_status_check", sql`status IN ('active', 'voided')`),
    index("idx_attendance_justifications_lookup").on(t.userId, t.memberId, t.date),
    index("idx_attendance_justifications_user_date").on(t.userId, t.date, t.status),
    index("idx_attendance_justifications_member_kind").on(t.memberId, t.date, t.kind, t.status),
  ],
);

// reprimands: disciplinary record, PERSON-scoped (people.id) and never a
// time_off row (117/118). Soft delete: the row is never removed; deleted_at
// takes it out of the lists and keeps the audit trail (deleted_by/updated_at).
export const reprimands = tracker.table(
  "reprimands",
  {
    id: text("id").primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    date: date("date", { mode: "string" }).notNull(),
    note: text("note").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "string" }),
    deletedBy: text("deleted_by"),
  },
  (t) => [
    index("idx_reprimands_person_date").on(t.personId, t.date),
    // The active list filters deleted_at IS NULL: a partial index only carries
    // the live rows, so the scan stays proportional to the active set.
    index("idx_reprimands_person_active").on(t.personId, t.date).where(sql`deleted_at IS NULL`),
  ],
);

// time_off: direct supervisor load (001/011) — coexists with the
// vacation_requests approval flow, never mixed.
// `type` is 5 values since 073_sanction_type.sql widened the SQLite CHECK with
// 'sanction' (lib/db/schema.ts TIME_OFF_TYPES is the source of truth).
export const timeOff = tracker.table(
  "time_off",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().default("user-admin"),
    memberId: text("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    type: text("type").notNull(),
    status: text("status").notNull().default("pending"),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check(
      "time_off_type_check",
      sql`type IN ('vacation', 'license', 'sickness', 'holiday', 'sanction')`,
    ),
    check("time_off_status_check", sql`status IN ('pending', 'approved', 'rejected')`),
    check("time_off_range_check", sql`end_date >= start_date`),
    index("idx_timeoff_member").on(t.memberId),
    index("idx_timeoff_start").on(t.startDate),
    index("idx_timeoff_user").on(t.userId),
  ],
);

// ---------------------------------------------------------------------------
// Boards, notifications, groups
// ---------------------------------------------------------------------------

// boards: Excalidraw scenes per tenant (012).
export const boards = tracker.table(
  "boards",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    sceneJson: text("scene_json").notNull().default("{}"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [index("idx_boards_user_updated").on(t.userId, t.updatedAt)],
);

// notifications: one row per recipient; exactly one of recipient_user_id /
// recipient_role (033). Delivery is idempotent via unique_key.
export const notifications = tracker.table(
  "notifications",
  {
    id: text("id").primaryKey(),
    recipientUserId: text("recipient_user_id").references(() => users.id),
    recipientRole: text("recipient_role"),
    type: text("type").notNull(),
    severity: text("severity").notNull(),
    metadata: text("metadata").notNull().default("{}"),
    uniqueKey: text("unique_key").notNull().unique(),
    readAt: timestamp("read_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check("notifications_role_check", sql`recipient_role IN ('supervisor', 'pm')`),
    check("notifications_severity_check", sql`severity IN ('info', 'warning', 'critical')`),
    check(
      "notifications_recipient_check",
      sql`(recipient_user_id IS NULL) <> (recipient_role IS NULL)`,
    ),
    index("idx_notifications_user_created").on(t.recipientUserId, t.createdAt),
    index("idx_notifications_role_created").on(t.recipientRole, t.createdAt),
  ],
);

// notification_prefs: one row per user (038).
export const notificationPrefs = tracker.table("notification_prefs", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  prefsJson: text("prefs_json").notNull().default("{}"),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
});

// task_groups + task_group_members: owner-scoped custom person groups (039).
export const taskGroups = tracker.table(
  "task_groups",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    unique("task_groups_owner_name_unique").on(t.ownerUserId, t.name),
    index("idx_task_groups_owner").on(t.ownerUserId),
    // COLLATE NOCASE parity (task-groups.ts ORDER BY g.name NOCASE).
    index("idx_task_groups_name_lower").on(sql`lower(${t.name})`),
  ],
);

export const taskGroupMembers = tracker.table(
  "task_group_members",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => taskGroups.id, { onDelete: "cascade" }),
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    unique("task_group_members_group_person_unique").on(t.groupId, t.personId),
    index("idx_task_group_members_group").on(t.groupId),
    // FK without a leading index (people.id -> task_group_members.person_id).
    index("idx_task_group_members_person").on(t.personId),
  ],
);

// ---------------------------------------------------------------------------
// Holidays (validated slices 01/02)
// ---------------------------------------------------------------------------

// holidays: shared Argentine-holiday cache (041). DATE PK.
//
// DECISION (source CHECK): SQLite had no CHECK (041_holidays.sql); the
// Postgres slice added `source IN ('api','override','fallback','manual')` as
// intentional hardening. Every write path stays inside that domain:
// fetchYear -> 'api', FALLBACK_DATASET -> 'fallback', OVERRIDES_2027 ->
// 'override', PM upsert in lib/actions/holidays.ts -> 'manual'; and
// Holiday["source"] is a literal union, so an out-of-domain value can only be
// a bug. Keep the CHECK.
export const holidays = tracker.table(
  "holidays",
  {
    date: date("date", { mode: "string" }).primaryKey(),
    name: text("name").notNull(),
    type: text("type").notNull().default("feriado"),
    source: text("source").notNull().default("api"),
  },
  (t) => [
    check("holidays_source_check", sql`source IN ('api', 'override', 'fallback', 'manual')`),
  ],
);

// holidays_cache_meta: opaque string KV (e.g. last_fetch ART date).
export const holidaysCacheMeta = tracker.table("holidays_cache_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// holiday_removals: PM-cancelled dates the daily sync must skip (046).
export const holidayRemovals = tracker.table("holiday_removals", {
  date: date("date", { mode: "string" }).primaryKey(),
  removedAt: date("removed_at", { mode: "string" }).notNull(),
});

// ---------------------------------------------------------------------------
// Vacations (members + supervisors)
// ---------------------------------------------------------------------------

// vacation_requests: dual-approval flow (supervisor + PM), multi-block via
// vacation_blocks (039/042). start/end_date stay as the envelope (min/max).
export const vacationRequests = tracker.table(
  "vacation_requests",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    memberId: text("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    celula: text("celula").notNull(),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    blocks: integer("blocks").notNull(),
    statusSupervisor: text("status_supervisor").notNull().default("pending"),
    statusPm: text("status_pm").notNull().default("pending"),
    rejectionReason: text("rejection_reason"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check("vacation_requests_blocks_check", sql`blocks BETWEEN 1 AND 3`),
    check(
      "vacation_requests_status_supervisor_check",
      sql`status_supervisor IN ('pending', 'approved', 'rejected')`,
    ),
    check(
      "vacation_requests_status_pm_check",
      sql`status_pm IN ('pending', 'approved', 'rejected')`,
    ),
    check("vacation_requests_range_check", sql`end_date >= start_date`),
    // FKs without a leading index: both cascade on user/member delete.
    index("idx_vacation_requests_user").on(t.userId),
    index("idx_vacation_requests_member").on(t.memberId),
  ],
);

// vacation_blocks: normalized 7-day blocks (042); excl_end (043/044) is the
// last day that actually blocks the cell (excludes holiday-shifted days).
export const vacationBlocks = tracker.table(
  "vacation_blocks",
  {
    requestId: text("request_id")
      .notNull()
      .references(() => vacationRequests.id, { onDelete: "cascade" }),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    exclEnd: date("excl_end", { mode: "string" }),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.startDate] }),
    check("vacation_blocks_range_check", sql`end_date >= start_date`),
    index("idx_vacation_blocks_dates").on(t.startDate, t.endDate),
    index("idx_vacation_blocks_request").on(t.requestId),
  ],
);

// vacation_user_config: seniority + max blocks per member (040).
export const vacationUserConfig = tracker.table(
  "vacation_user_config",
  {
    memberId: text("member_id")
      .primaryKey()
      .references(() => members.id, { onDelete: "cascade" }),
    seniorityYears: integer("seniority_years").notNull().default(0),
    maxBlocks: integer("max_blocks").notNull().default(2),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [check("vacation_user_config_max_blocks_check", sql`max_blocks BETWEEN 2 AND 3`)],
);

// vacation_supervisor_requests: supervisor self-service, PM-only approval,
// no rejection state — pending | approved | cancelled (047).
export const vacationSupervisorRequests = tracker.table(
  "vacation_supervisor_requests",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    celula: text("celula").notNull(),
    status: text("status").notNull().default("pending"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check(
      "vacation_supervisor_requests_status_check",
      sql`status IN ('pending', 'approved', 'cancelled')`,
    ),
    index("idx_vac_sup_req_celula").on(t.celula, t.status),
    // FK without a leading index (users.id -> ...user_id, ON DELETE CASCADE).
    index("idx_vac_sup_req_user").on(t.userId),
  ],
);

export const vacationSupervisorBlocks = tracker.table(
  "vacation_supervisor_blocks",
  {
    requestId: text("request_id")
      .notNull()
      .references(() => vacationSupervisorRequests.id, { onDelete: "cascade" }),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    exclEnd: date("excl_end", { mode: "string" }),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.startDate] }),
    check("vacation_supervisor_blocks_range_check", sql`end_date >= start_date`),
  ],
);

export const vacationSupervisorConfig = tracker.table(
  "vacation_supervisor_config",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    maxBlocks: integer("max_blocks").notNull().default(2),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [check("vacation_supervisor_config_max_blocks_check", sql`max_blocks BETWEEN 2 AND 3`)],
);

// ---------------------------------------------------------------------------
// Seguimiento (initiative deliveries + manual RPC links)
// ---------------------------------------------------------------------------

// initiatives: catalog, one row per RPC schema_id (049, first-wins) +
// management surface (085): per-initiative gap tolerance and archiving.
export const initiatives = tracker.table("initiatives", {
  schemaId: text("schema_id").primaryKey(),
  name: text("name").notNull(),
  teamOwner: text("team_owner"),
  bu: text("bu"),
  track: text("track"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  // Base of the excess model for this initiative (085). DEFAULT 120 is a DDL
  // backstop mirroring tasks.max_gap_tolerance_seconds (081); the edit form
  // always sets it via assertMaxGapToleranceSeconds.
  maxGapToleranceSeconds: integer("max_gap_tolerance_seconds").notNull().default(120),
  // Reversible flag, never DELETE (085): NULL = active. History
  // (initiative_deliveries, the 077/084 aggregates, the 082 buckets) is kept
  // intact and the sync skips archived initiatives. Mirrors tasks.archived_at.
  archivedAt: timestamp("archived_at", { withTimezone: true, mode: "string" }),
}, (t) => [
  // COLLATE NOCASE parity (initiatives.ts ORDER BY name NOCASE).
  index("idx_initiatives_name_lower").on(sql`lower(${t.name})`),
]);

// initiative_delivery_daily: daily deliveries aggregate, DDL only (077).
//
// /analytics' platform panel (getInitiativeAnalytics) reads whole ranges of
// `initiative_deliveries` (145,568 rows over 17 art_date days on the prod
// copy); this materializes the per-(art_date, schema_id, rpc_username) day
// totals so that read scans ~953 rows instead.
//
// DDL ONLY — population is an idempotent JS boot backfill
// (lib/db/backfill-delivery-daily.ts), not a SQL INSERT: the migration runner
// only executes `.sql`, and SQLite `lower()` is ASCII-only while the live read
// path keys with JS `trim().toLowerCase()`, so the fold MUST share the read
// path's normalizeDeliveryUsername helper. `rpc_username` therefore stores the
// NORMALIZED key.
export const initiativeDeliveryDaily = tracker.table(
  "initiative_delivery_daily",
  {
    artDate: date("art_date", { mode: "string" }).notNull(),
    schemaId: text("schema_id").notNull(),
    rpcUsername: text("rpc_username").notNull(),
    doneCount: integer("done_count").notNull(),
    retryCount: integer("retry_count").notNull(),
    sumDuration: doublePrecision("sum_duration").notNull(),
    rpcFullName: text("rpc_full_name"),
    lastSubmittedAt: timestamp("last_submitted_at", {
      withTimezone: true,
      mode: "string",
    }),
    // 103: earliest start ISO of the day (same `toInterval` rule as tombstones);
    // NULL when no winning delivery has a valid span.
    firstStartAt: timestamp("first_start_at", { withTimezone: true, mode: "string" }),
    // 104: valid gross seconds (spans crossing ART midnight excluded).
    // `sum_duration` stays untouched for the previous consumers.
    // DOUBLE, not integer: it is a computed duration and the fold produces
    // fractional seconds (the real data has 29822.49); an int4 column rejects
    // the writer's value.
    sumValidDuration: doublePrecision("sum_valid_duration").notNull().default(0),
    // 084 merged: bache aggregate for the SAME grain (day, initiative, user).
    // Before this, initiative_daily_gap_stats had an identical PK; keeping two
    // tables meant two writes and a join for a row that always exists together.
    bacheSeconds: doublePrecision("bache_seconds").notNull().default(0),
    bacheCount: integer("bache_count").notNull().default(0),
    // Freshness of the fold. Replaces initiative_delivery_daily_meta (backfill
    // completion) and the dirty markers: one timestamp per row answers "is this
    // day up to date?" without auxiliary tables.
    computedAt: timestamp("computed_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.artDate, t.schemaId, t.rpcUsername] }),
    // The `?schema=` variant: (schema_id, art_date) range scan that CARRIES the
    // payload columns so the scan is index-only. Includes the 103/104 columns
    // (`first_start_at`, `sum_valid_duration`) that /analytics reads, so the
    // covering promise still holds after they were added.
    index("idx_initiative_delivery_daily_schema_date").on(
      t.schemaId,
      t.artDate,
      t.rpcUsername,
      t.doneCount,
      t.retryCount,
      t.sumDuration,
      t.rpcFullName,
      t.lastSubmittedAt,
      t.firstStartAt,
      t.sumValidDuration,
    ),
  ],
);

// initiative_user_metrics: per-(initiative, user) supervision metrics, DDL
// only (084).
//
// Supervision views must NOT aggregate history at render time (M1.3: zero
// aggregations per request). The worker precomputes tasks done, average time
// per task and average gap per initiative+user in ONE upsert batch per sync
// (M1.1); the views read the persisted row. Discardable and self-healing: it
// is recomputed in full on every sync (M3.2), so there is no incremental
// update and no historical backfill. `source` ('sheet' | 'supabase') records
// which side produced the row.
export const initiativeUserMetrics = tracker.table(
  "initiative_user_metrics",
  {
    initiativeId: text("initiative_id").notNull(),
    userKey: text("user_key").notNull(),
    source: text("source").notNull(),
    tasksDone: integer("tasks_done").notNull(),
    sumTaskSeconds: integer("sum_task_seconds").notNull(),
    avgTaskSeconds: doublePrecision("avg_task_seconds").notNull(),
    bacheSeconds: integer("bache_seconds").notNull(),
    bacheDays: integer("bache_days").notNull(),
    avgBacheSeconds: doublePrecision("avg_bache_seconds").notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.initiativeId, t.userKey] })],
);

// initiative_delivery_projection: lossless, bounded read projection for
// delivery detail (090). It is DERIVED from the platform RPC: the raw rows are
// never stored. One JSON row holds at most 256 events, avoiding both the
// 205k-row range read and huge JSON cells.
export const initiativeDeliveryProjection = tracker.table(
  "initiative_delivery_projection",
  {
    artDate: date("art_date", { mode: "string" }).notNull(),
    schemaId: text("schema_id").notNull(),
    rpcUsername: text("rpc_username").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    eventCount: integer("event_count").notNull(),
    eventsJson: text("events_json").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.artDate, t.schemaId, t.rpcUsername, t.chunkIndex] }),
    index("idx_initiative_delivery_projection_schema_date").on(t.schemaId, t.artDate),
  ],
);

// seguimiento_prefs: fast initiative view per user (/seguimiento and
// /pm/seguimiento) (080). One row per user; schemas_json is the ordered list of
// VISIBLE pills (favorites: values of the ?schema= filter — platform schema_id
// or pure sheet-task id — in the user's order). Filtering stays single-select:
// this only decides WHICH pills the row shows, it never concatenates
// initiatives into the view. Single-row JSON (like notification_prefs): one
// write per save, no relational queries.
export const seguimientoPrefs = tracker.table("seguimiento_prefs", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  schemasJson: text("schemas_json").notNull().default("[]"),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
});

// rpc_person_links: manual RPC username -> person mapping (053), consulted
// before the automatic matcher. Never touches people.google_email.
export const rpcPersonLinks = tracker.table(
  "rpc_person_links",
  {
    rpcUsername: text("rpc_username").primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [index("idx_rpc_person_links_person").on(t.personId)],
);

// slack_assign_greeted: daily greeting state per (person, ART date) (054).
export const slackAssignGreeted = tracker.table(
  "slack_assign_greeted",
  {
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    date: date("date", { mode: "string" }).notNull(),
    followups: integer("followups").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.personId, t.date] })],
);

// ---------------------------------------------------------------------------
// PeopleForce mirror (read-only, person-scoped)
// ---------------------------------------------------------------------------

// peopleforce_leaves: official leaves only (058) + detail columns (059).
export const peopleforceLeaves = tracker.table(
  "peopleforce_leaves",
  {
    id: text("id").primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    memberId: text("member_id").notNull(),
    leaveType: text("leave_type").notNull(),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    endsOn: date("ends_on", { mode: "string" }).notNull(),
    halfDay: text("half_day"),
    official: integer("official").notNull().default(1),
    employeeEmail: text("employee_email").notNull(),
    employeeName: text("employee_name"),
    comment: text("comment"),
    approvalsJson: text("approvals_json").notNull().default("[]"),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check(
      "peopleforce_leaves_half_day_check",
      sql`half_day IN ('morning', 'afternoon') OR half_day IS NULL`,
    ),
    check("peopleforce_leaves_official_check", sql`official IN (0, 1)`),
    check("peopleforce_leaves_range_check", sql`ends_on >= starts_on`),
    index("idx_pf_leaves_person_range").on(t.personId, t.startsOn, t.endsOn),
  ],
);

// peopleforce_sync_meta: day-marker KV for the PF sync.
export const peopleforceSyncMeta = tracker.table("peopleforce_sync_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// peopleforce_unmatched: PF employees with no person/member match (058).
export const peopleforceUnmatched = tracker.table("peopleforce_unmatched", {
  id: text("id").primaryKey(),
  employeeName: text("employee_name").notNull(),
  email: text("email").notNull(),
  leaveType: text("leave_type").notNull(),
  startsOn: date("starts_on", { mode: "string" }).notNull(),
  endsOn: date("ends_on", { mode: "string" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
});

// peopleforce_leave_cancellations (107): manual deactivation of a leave's
// validation. The mirror row stays intact so the sync never re-enables it;
// reactivating = deleting the row.
export const peopleforceLeaveCancellations = tracker.table("peopleforce_leave_cancellations", {
  pfId: text("pf_id").primaryKey(),
  cancelledBy: text("cancelled_by"),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "string" }).notNull(),
  reason: text("reason"),
});

// ---------------------------------------------------------------------------
// Weekend guardias
// ---------------------------------------------------------------------------

// weekend_polls: availability polls detected per channel (058).
export const weekendPolls = tracker.table(
  "weekend_polls",
  {
    id: text("id").primaryKey(),
    channelId: text("channel_id").notNull(),
    messageTs: text("message_ts").notNull(),
    saturdayDate: date("saturday_date", { mode: "string" }),
    sundayDate: date("sunday_date", { mode: "string" }),
    // Third date from a holiday glued to the weekend (migration 093).
    // NULL = a normal two-day weekend.
    extraDate: date("extra_date", { mode: "string" }),
    // Full ISO day list of the poll (migration 119, SQLite). `extra_date` can
    // only hold one extra day, so a poll naming Monday AND Tuesday lost one.
    // NULL = legacy poll (fall back to saturday/sunday/extraDate).
    daysJson: text("days_json"),
    rawText: text("raw_text").notNull(),
    scannedAt: timestamp("scanned_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    unique("weekend_polls_channel_ts_unique").on(t.channelId, t.messageTs),
    index("idx_weekend_polls_channel").on(t.channelId),
  ],
);

// weekend_poll_reactions: categorized reactions per (poll, slack user) (058).
export const weekendPollReactions = tracker.table(
  "weekend_poll_reactions",
  {
    id: text("id").primaryKey(),
    pollId: text("poll_id")
      .notNull()
      .references(() => weekendPolls.id),
    slackUserId: text("slack_user_id").notNull(),
    personId: text("person_id").references(() => people.id),
    dayChoice: text("day_choice").notNull(),
    // 095: exact per-day availability; NULL preserves the historical choice.
    availableDays: text("available_days"),
    conflict: integer("conflict").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check(
      "weekend_poll_reactions_day_choice_check",
      sql`day_choice IN ('both', 'saturday', 'sunday', 'none', 'conflict', 'friday', 'monday', 'tuesday')`,
    ),
    unique("weekend_poll_reactions_poll_user_unique").on(t.pollId, t.slackUserId),
    index("idx_weekend_poll_reactions_person").on(t.personId),
  ],
);

// weekend_assignments: REAL weekend work, source of "worked last weekend"
// (058) + on-duty supervisor flag (060).
export const weekendAssignments = tracker.table(
  "weekend_assignments",
  {
    id: text("id").primaryKey(),
    date: date("date", { mode: "string" }).notNull(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    isOnDuty: integer("is_on_duty").notNull().default(0),
  },
  (t) => [
    unique("weekend_assignments_date_person_unique").on(t.date, t.personId),
    index("idx_weekend_assignments_date").on(t.date),
    index("idx_weekend_assignments_person").on(t.personId),
  ],
);

// weekend_quotas: dynamic slots per date (058).
export const weekendQuotas = tracker.table("weekend_quotas", {
  date: date("date", { mode: "string" }).primaryKey(),
  slots: integer("slots").notNull(),
});

// weekend_channels: cell -> Slack poll channel map (058).
export const weekendChannels = tracker.table("weekend_channels", {
  celula: text("celula").primaryKey(),
  channelId: text("channel_id").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
});

// slack_person_links: manual slack_user_id -> person fallback (058).
export const slackPersonLinks = tracker.table(
  "slack_person_links",
  {
    slackUserId: text("slack_user_id").primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [index("idx_slack_person_links_person").on(t.personId)],
);

// weekend_manual_candidates: manual board candidates per (cell, person) (059).
export const weekendManualCandidates = tracker.table(
  "weekend_manual_candidates",
  {
    id: text("id").primaryKey(),
    celula: text("celula").notNull(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    dayChoice: text("day_choice").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    check(
      "weekend_manual_candidates_day_choice_check",
      sql`day_choice IN ('both', 'saturday', 'sunday', 'none', 'friday', 'monday', 'tuesday')`,
    ),
    unique("weekend_manual_candidates_celula_person_unique").on(t.celula, t.personId),
    index("idx_weekend_manual_candidates_celula").on(t.celula),
    // FK without a leading index (people.id -> weekend_manual_candidates.person_id).
    index("idx_weekend_manual_candidates_person").on(t.personId),
  ],
);

// weekend_drafts: persisted per-weekend draft board (061).
export const weekendDrafts = tracker.table(
  "weekend_drafts",
  {
    weekendKey: text("weekend_key").primaryKey(),
    saturdayDate: date("saturday_date", { mode: "string" }).notNull(),
    sundayDate: date("sunday_date", { mode: "string" }).notNull(),
    payload: text("payload").notNull(),
    updatedBy: text("updated_by"),
    updatedByName: text("updated_by_name"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
    version: integer("version").notNull().default(0),
  },
  (t) => [index("idx_weekend_drafts_dates").on(t.saturdayDate, t.sundayDate)],
);

// weekend_sync_requests: sync queue for the VPS worker (062).
export const weekendSyncRequests = tracker.table(
  "weekend_sync_requests",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("pending"),
    payload: text("payload").notNull().default("{}"),
    requestedBy: text("requested_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
    result: text("result"),
  },
  (t) => [
    check("weekend_sync_requests_kind_check", sql`kind IN ('scan', 'post')`),
    check(
      "weekend_sync_requests_status_check",
      sql`status IN ('pending', 'running', 'done', 'error')`,
    ),
    index("idx_weekend_sync_requests_status").on(t.status, t.createdAt),
  ],
);

// weekend_board_state: server-authoritative board (067) + weekly lifecycle
// markers (068).
export const weekendBoardState = tracker.table("weekend_board_state", {
  id: text("id").primaryKey(),
  payload: text("payload").notNull(),
  revision: integer("revision").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  weekendKey: text("weekend_key"),
  cleanedWeekendKey: text("cleaned_weekend_key"),
});

// ---------------------------------------------------------------------------
// Async ingest queue (worker VPS intake)
// ---------------------------------------------------------------------------

// ingest_jobs: async ingest queue for Sheets pushes (079).
//
// Apps Script POSTs to the worker sidecar (node:http, no framework); the
// worker enqueues (fast 202) and drains via ingestSheetPush — the same
// pipeline as POST /api/ingest/sheets, minus the Vercel compute. Mirror of
// weekend_sync_requests (062): global FIFO by created_at, a per-planilla lock
// so the same planilla never processes twice in parallel (single worker:
// SELECT + conditional UPDATE is enough), and an attempts budget for transient
// failures. `payload` stores the validated ingest body as JSON; `result` is a
// short human-readable summary (truncated on write).
export const ingestJobs = tracker.table(
  "ingest_jobs",
  {
    id: text("id").primaryKey(),
    planilla: text("planilla").notNull(),
    payload: text("payload").notNull().default("{}"),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
    result: text("result"),
  },
  (t) => [
    check("ingest_jobs_status_check", sql`status IN ('pending', 'running', 'done', 'error')`),
    index("idx_ingest_jobs_status").on(t.status, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// Daily guardia, meetings, gap justifications
// ---------------------------------------------------------------------------

// daily_guardia_fun_facts + daily_guardia_posts: supervisor daily brief,
// deterministic rotation anchored 2026-09-10 (063/064).
export const dailyGuardiaFunFacts = tracker.table(
  "daily_guardia_fun_facts",
  {
    id: text("id").primaryKey(),
    factText: text("fact_text").notNull(),
    factHash: text("fact_hash").notNull().unique(),
    lang: text("lang").notNull().default("es"),
    source: text("source"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true, mode: "string" }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "string" }),
    useCount: integer("use_count").notNull().default(0),
  },
  (t) => [index("idx_daily_guardia_fun_facts_last_used").on(t.lastUsedAt)],
);

export const dailyGuardiaPosts = tracker.table(
  "daily_guardia_posts",
  {
    calendarDate: date("calendar_date", { mode: "string" }).primaryKey(),
    businessDayIndex: integer("business_day_index").notNull(),
    supersGroupKey: text("supers_group_key").notNull(),
    supersLabel: text("supers_label").notNull(),
    ignawebGroupKey: text("ignaweb_group_key").notNull(),
    ignawebLabel: text("ignaweb_label").notNull(),
    funFactId: text("fun_fact_id"),
    slackChannelId: text("slack_channel_id").notNull(),
    slackTs: text("slack_ts"),
    status: text("status").notNull().default("pending"),
    error: text("error"),
    renderedText: text("rendered_text"),
    requestedBy: text("requested_by").notNull().default("worker"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true, mode: "string" }),
    /** Lease del claim (107): cuándo se RECLAMÓ, no cuándo se reservó la fila. */
    postingAt: timestamp("posting_at", { withTimezone: true, mode: "string" }),
    funFactAttempted: integer("fun_fact_attempted").notNull().default(0),
  },
  (t) => [
    check(
      "daily_guardia_posts_status_check",
      sql`status IN ('pending', 'posted', 'skipped', 'error')`,
    ),
    index("idx_daily_guardia_posts_status").on(t.status),
  ],
);

// person_meetings: Google Calendar events, read-only mirror (037).
export const personMeetings = tracker.table(
  "person_meetings",
  {
    id: text("id").primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    googleEventId: text("google_event_id").notNull(),
    title: text("title"),
    start: timestamp("start", { withTimezone: true, mode: "string" }).notNull(),
    end: timestamp("end", { withTimezone: true, mode: "string" }).notNull(),
    dateArt: date("date_art", { mode: "string" }).notNull(),
    status: text("status").notNull().default("confirmed"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    unique("person_meetings_person_event_unique").on(t.personId, t.googleEventId),
    index("idx_person_meetings_person_date").on(t.personId, t.dateArt),
  ],
);

// gap_justifications: immutable motive + optional link over a gap window
// (065); Supabase rows anchor to person_id with member_id "" (066).
export const gapJustifications = tracker.table(
  "gap_justifications",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    memberId: text("member_id").notNull(),
    personId: text("person_id"),
    gapDate: date("gap_date", { mode: "string" }).notNull(),
    windowFrom: text("window_from").notNull(),
    windowTo: text("window_to").notNull(),
    minutes: integer("minutes").notNull(),
    motive: text("motive").notNull(),
    link: text("link"),
    authorUserId: text("author_user_id").notNull(),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    voidedAt: timestamp("voided_at", { withTimezone: true, mode: "string" }),
    // Own anchor for justified EXCESS (083). A justified excess cannot hang off
    // a synthetic window (that would collide with the real gap keys), so the
    // row stores its own (date, period) and `anchor_kind` tells the two flows
    // apart: 'window' (default, every pre-083 row and every gap row) vs
    // 'excess'. `excess_date`/`excess_period` stay NULL on 'window' rows, which
    // keep anchoring on gap_date + window_from/window_to.
    anchorKind: text("anchor_kind").notNull().default("window"),
    excessDate: date("excess_date", { mode: "string" }),
    excessPeriod: text("excess_period"),
  },
  (t) => [
    check("gap_justifications_status_check", sql`status IN ('active', 'voided')`),
    index("idx_gap_justifications_lookup").on(t.taskId, t.memberId, t.gapDate),
    index("idx_gap_justifications_person_lookup").on(t.taskId, t.personId, t.gapDate),
    // Serves the justified-excess read by period (083).
    index("idx_gap_justifications_excess_lookup").on(
      t.taskId,
      t.excessDate,
      t.excessPeriod,
    ),
  ],
);

// gap_excess_buckets: accumulated excess per (person scope, task, date,
// period) (082).
//
// One bucket per (person, task, date, period) is deliberate: a bucket per
// person would make its tasks SHARE the 1 h cap and break R2. `scope_key`
// unifies the dual anchoring — `member:<id>` (sheet) and `person:<id>`
// (Supabase), mirroring gap_justifications (065/066). `cap_seconds` is
// persisted (default 3600) so a future cap change never reinterprets history.
export const gapExcessBuckets = tracker.table(
  "gap_excess_buckets",
  {
    id: text("id").primaryKey(),
    scopeKey: text("scope_key").notNull(),
    taskId: text("task_id").notNull(),
    bucketDate: date("bucket_date", { mode: "string" }).notNull(),
    period: text("period").notNull(),
    excessSeconds: integer("excess_seconds").notNull(),
    capSeconds: integer("cap_seconds").notNull().default(3600),
    computedAt: timestamp("computed_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    // Natural key of the upsert.
    uniqueIndex("idx_gap_excess_buckets_key").on(
      t.taskId,
      t.scopeKey,
      t.bucketDate,
      t.period,
    ),
    // Serves the day/task reads of the overview.
    index("idx_gap_excess_buckets_range").on(t.bucketDate, t.taskId),
  ],
);

// ---------------------------------------------------------------------------
// Daily tasks (bank + assignments + open events + login logs)
// ---------------------------------------------------------------------------

// task_bank: reusable task catalog, shared or private scope (028/034).
export const taskBank = tracker.table(
  "task_bank",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    link: text("link").notNull(),
    description: text("description"),
    scope: text("scope").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    check("task_bank_scope_check", sql`scope IN ('shared', 'private')`),
    index("idx_task_bank_position").on(t.position),
    // FK without a leading index: users.id -> task_bank.created_by cascades.
    index("idx_task_bank_created_by").on(t.createdBy),
    // COLLATE NOCASE parity (task-assignments.ts ORDER BY b.title NOCASE).
    index("idx_task_bank_title_lower").on(sql`lower(${t.title})`),
  ],
);

// task_assignments: per-person per-day assignments with frozen link (028)
// and explicit order (035).
export const taskAssignments = tracker.table(
  "task_assignments",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => taskBank.id),
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    assignDate: date("assign_date", { mode: "string" }).notNull(),
    assignedBy: text("assigned_by")
      .notNull()
      .references(() => users.id),
    linkSnapshot: text("link_snapshot").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    unique("task_assignments_task_person_date_unique").on(t.taskId, t.personId, t.assignDate),
    index("idx_assign_date").on(t.assignDate),
    index("idx_assign_person_date").on(t.personId, t.assignDate),
    index("idx_task_assignments_person_date_position").on(t.personId, t.assignDate, t.position),
    // FK without a leading index (users.id -> task_assignments.assigned_by).
    index("idx_task_assignments_assigned_by").on(t.assignedBy),
  ],
);

// task_open_events: passive open tracking (028).
export const taskOpenEvents = tracker.table(
  "task_open_events",
  {
    id: text("id").primaryKey(),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => taskAssignments.id),
    openedAt: timestamp("opened_at", { withTimezone: true, mode: "string" }).notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
  },
  (t) => [index("idx_open_assignment").on(t.assignmentId, t.openedAt)],
);

// login_logs: person login attempts; matched=0 is an unmatched alert (028).
export const loginLogs = tracker.table(
  "login_logs",
  {
    id: text("id").primaryKey(),
    personId: text("person_id").references(() => people.id),
    email: text("email").notNull(),
    loggedInAt: timestamp("logged_in_at", { withTimezone: true, mode: "string" }).notNull(),
    ip: text("ip"),
    location: text("location"),
    userAgent: text("user_agent"),
    matched: integer("matched").notNull(),
    // IP intel (migración 108): null = sin dato. 0/1 flags stay INTEGER to
    // preserve the libsql number semantics; ip_signals is the JSON array text.
    ipCountry: text("ip_country"),
    ipAsn: text("ip_asn"),
    ipOrg: text("ip_org"),
    // ipwho.is (migración 126): segundo proveedor de geolocalización, en
    // paralelo con IPinfo. Nullable como las de 108.
    ipwhoCountry: text("ipwho_country"),
    ipwhoAsn: text("ipwho_asn"),
    ipwhoOrg: text("ipwho_org"),
    ipwhoLocation: text("ipwho_location"),
    ipIsVpn: integer("ip_is_vpn"),
    ipIsProxy: integer("ip_is_proxy"),
    ipVerdict: text("ip_verdict"),
    ipScore: doublePrecision("ip_score"),
    ipConfidence: doublePrecision("ip_confidence"),
    ipSignals: text("ip_signals"),
    ipRequestId: text("ip_request_id"),
    ipRisk: text("ip_risk"),
  },
  (t) => [
    index("idx_login_person").on(t.personId, t.loggedInAt),
    index("idx_login_logs_matched_at").on(t.matched, t.loggedInAt),
  ],
);

// ---------------------------------------------------------------------------
// API tokens + feedback idempotency (094) and the sheet recompute queue (092)
// ---------------------------------------------------------------------------

// api_tokens: one external credential per supervisor (users.id). Only the
// sha256 hex of the clear token is ever persisted; revoking stamps revoked_at
// instead of deleting (audit trail).
export const apiTokens = tracker.table(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    label: text("label"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [index("idx_api_tokens_token_hash").on(t.tokenHash)],
);

// api_feedback_requests: idempotency of POST /api/feedback by
// (user_id, idempotency_key). A replay returns the already-created record_id.
export const apiFeedbackRequests = tracker.table(
  "api_feedback_requests",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    recordId: text("record_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [unique("api_feedback_requests_user_key_unique").on(t.userId, t.idempotencyKey)],
);

// task_recompute_queue: dirty (task, date) pairs the sheets push enqueues and a
// worker drain coalesces into one recompute per task (092). The composite PK
// makes the enqueue idempotent; requested_at refreshes on every enqueue so the
// pending-age health signal reflects the latest request.
export const taskRecomputeQueue = tracker.table(
  "task_recompute_queue",
  {
    taskId: text("task_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.date] })],
);

// ---------------------------------------------------------------------------
// Employee late warnings (096) + captcha tracking (098-102) and the hourly /
// per-user delivery aggregates (105/106)
// ---------------------------------------------------------------------------

// employee_warning_meta: durable rollout KV for the late-warning feature (096);
// 097 only raises the `activated_at` floor when a later deployment moved it.
export const employeeWarningMeta = tracker.table("employee_warning_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// employee_login_days: one first-login per (person, ART day), the raw signal the
// weekly counter folds (096). `state` keeps a counted arrival immutable; the
// `_week` index serves the weekly count read.
export const employeeLoginDays = tracker.table(
  "employee_login_days",
  {
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    localDate: date("local_date", { mode: "string" }).notNull(),
    weekStart: date("week_start", { mode: "string" }).notNull(),
    firstAt: timestamp("first_at", { withTimezone: true, mode: "string" }).notNull(),
    loginLogId: text("login_log_id").notNull(),
    state: text("state").notNull(),
    reason: text("reason"),
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.localDate] }),
    check(
      "employee_login_days_state_check",
      sql`state IN ('pending', 'counted', 'excluded', 'error')`,
    ),
    index("employee_login_days_week").on(t.personId, t.weekStart, t.state),
    // 115: four lookups go by login_log_id; without this every one scans.
    index("employee_login_days_login").on(t.loginLogId),
  ],
);

// employee_late_warning_logs: ONE warning per (person, week) with its delivery
// lifecycle (096). `weekly_count = 3` is a CHECK, so a row can only exist for a
// full three-late week.
export const employeeLateWarningLogs = tracker.table(
  "employee_late_warning_logs",
  {
    id: text("id").primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id),
    weekStart: date("week_start", { mode: "string" }).notNull(),
    localDate: date("local_date", { mode: "string" }).notNull(),
    firstAt: timestamp("first_at", { withTimezone: true, mode: "string" }).notNull(),
    personName: text("person_name").notNull(),
    email: text("email"),
    celula: text("celula"),
    weeklyCount: integer("weekly_count").notNull(),
    message: text("message").notNull(),
    status: text("status").notNull(),
    error: text("error"),
    channel: text("channel"),
    slackTs: text("slack_ts"),
    attemptedAt: timestamp("attempted_at", { withTimezone: true, mode: "string" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    check("employee_late_warning_logs_weekly_count_check", sql`weekly_count = 3`),
    check(
      "employee_late_warning_logs_status_check",
      sql`status IN ('pending', 'sending', 'sent', 'failed', 'uncertain')`,
    ),
    unique("employee_late_warning_logs_person_week_unique").on(t.personId, t.weekStart),
    index("employee_warning_logs_date").on(t.localDate),
  ],
);

// captcha_tasks: one row per external captcha task.id (098), raw provider
// payload plus the ART date derived from `completed_at` (fallback `claimed_at`).
// The three lookups keep the SQLite index names.
//
// `created_at`/`claimed_at`/`completed_at` are the provider's float epoch
// seconds, NOT timestamps. `art_date` stays TEXT on purpose: the provider gives
// no completion time for some rows, so the insert path writes '' (a DATE column
// cannot accept that, and the SQLite DEFAULT is '').
export const captchaTasks = tracker.table(
  "captcha_tasks",
  {
    id: text("id").primaryKey(),
    phoneId: text("phone_id"),
    host: text("host"),
    provider: text("provider"),
    completionReason: text("completion_reason").notNull().default("unknown"),
    completedBy: text("completed_by").notNull().default(""),
    createdAt: doublePrecision("created_at"),
    claimedAt: doublePrecision("claimed_at"),
    completedAt: doublePrecision("completed_at"),
    artDate: text("art_date").notNull().default(""),
    fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: "string" }).notNull(),
    rawJson: text("raw_json").notNull().default("{}"),
  },
  (t) => [
    index("idx_captcha_tasks_art_date").on(t.artDate),
    index("idx_captcha_tasks_completed_by").on(t.completedBy),
    index("idx_captcha_tasks_reason").on(t.completionReason),
    // 115: the date reads order by completed_at; the art_date-only index does
    // not cover the ORDER BY, so each range query sorted the range.
    index("idx_captcha_tasks_date_completed").on(t.artDate, t.completedAt),
  ],
);

// captcha_sync_state: one row per ART day holding the day's cookies, last tick
// and counters (098). `art_date` stays TEXT for the same reason as captcha_tasks.
export const captchaSyncState = tracker.table("captcha_sync_state", {
  artDate: text("art_date").primaryKey(),
  sessionCookie0: text("session_cookie_0"),
  sessionCookie1: text("session_cookie_1"),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }),
  lastTickAt: timestamp("last_tick_at", { withTimezone: true, mode: "string" }),
  lastStatus: text("last_status"),
  lastFetched: integer("last_fetched").notNull().default(0),
  lastInserted: integer("last_inserted").notNull().default(0),
});

// captcha_email_links: manual email -> person link keyed by the normalized email
// (099); prevails over the automatic email match. Supervisor-only writes.
export const captchaEmailLinks = tracker.table("captcha_email_links", {
  email: text("email").primaryKey(),
  personId: text("person_id").notNull(),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
});

// captcha_user_day_stats: roll-up diario por email (123). Cuando el crudo de
// `captcha_tasks` se purga a los 14 días, la UI lee este agregado: conteos,
// motivos, primera/última hora y los dos histogramas de 30 min (el de la
// página filtra classify=completed; el del diálogo cuenta cualquier
// completed_at). Los promedios NO se persisten: se derivan en caliente
// mientras la ventana todavía tiene crudo.
export const captchaUserDayStats = tracker.table(
  "captcha_user_day_stats",
  {
    artDate: date("art_date", { mode: "string" }).notNull(),
    email: text("email").notNull(),
    taken: integer("taken").notNull().default(0),
    completed: integer("completed").notNull().default(0),
    timedOut: integer("timed_out").notNull().default(0),
    banned: integer("banned").notNull().default(0),
    other: integer("other").notNull().default(0),
    reasonCounts: text("reason_counts").notNull().default("{}"),
    firstClaimedAt: timestamp("first_claimed_at", { withTimezone: true, mode: "string" }),
    firstCompletedAt: timestamp("first_completed_at", { withTimezone: true, mode: "string" }),
    lastCompletedAt: timestamp("last_completed_at", { withTimezone: true, mode: "string" }),
    halfHourCompleted: text("half_hour_completed").notNull().default("[]"),
    halfHourAny: text("half_hour_any").notNull().default("[]"),
    computedAt: timestamp("computed_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.artDate, t.email] })],
);


// captcha_bot_config: single row (id = 'singleton') with the dedicated Slack
// channel, threshold and ranking cut times (100). INTEGER 0/1 flags stay
// INTEGER to preserve the SQLite number semantics.
export const captchaBotConfig = tracker.table("captcha_bot_config", {
  id: text("id").primaryKey(),
  channelId: text("channel_id"),
  enabled: integer("enabled").notNull().default(1),
  // Interruptor independiente del ranking (122): apagarlo deja el aviso de
  // pendientes funcionando. `enabled` sigue siendo el maestro.
  rankingEnabled: integer("ranking_enabled").notNull().default(1),
  pendingThreshold: integer("pending_threshold").notNull().default(10),
  pendingAbove: integer("pending_above").notNull().default(0),
  weekdayTemporal: text("weekday_temporal").notNull().default("11:15"),
  weekdayCierre: text("weekday_cierre").notNull().default("17:00"),
  saturdayCut: text("saturday_cut").notNull().default("12:00"),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }),
});

// captcha_bot_templates: editable message bank per kind (100; seeded by 101,
// split into ranking_temporal / ranking_cierre by 102).
export const captchaBotTemplates = tracker.table(
  "captcha_bot_templates",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    body: text("body").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [index("idx_captcha_bot_templates_kind").on(t.kind)],
);

// captcha_bot_messages: sent-message history (100); the UNIQUE `slot`
// (YYYY-MM-DD|ranking|<corte>) is the ranking-cut idempotency guard.
export const captchaBotMessages = tracker.table(
  "captcha_bot_messages",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    slot: text("slot").notNull(),
    templateId: text("template_id"),
    text: text("text").notNull(),
    channelId: text("channel_id"),
    status: text("status").notNull(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [uniqueIndex("idx_captcha_bot_messages_slot").on(t.slot)],
);

// initiative_user_time_days: merged daily intervals per (day, source, scope,
// user) (106) — /analytics reads this aggregate instead of raw rows.
export const initiativeUserTimeDays = tracker.table(
  "initiative_user_time_days",
  {
    artDate: date("art_date", { mode: "string" }).notNull(),
    source: text("source").notNull(),
    scopeId: text("scope_id").notNull(),
    userKey: text("user_key").notNull(),
    unionSeconds: integer("union_seconds").notNull(),
    intervalsJson: text("intervals_json").notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true, mode: "string" }).notNull(),
    // 114: net of lunch + fixed breaks. NULL = not computed yet (pre-114 rows);
    // the reader derives it from intervals_json so the fix never depends on the
    // backfill having run.
    netSeconds: integer("net_seconds"),
    netIntervalsJson: text("net_intervals_json"),
    // 116: effective time (no double counting across initiatives), platform
    // only. Sheet rows stay NULL and readers fall back to the raw values.
    effectiveUnionSeconds: integer("effective_union_seconds"),
    effectiveIntervalsJson: text("effective_intervals_json"),
    netEffectiveSeconds: integer("net_effective_seconds"),
    netEffectiveIntervalsJson: text("net_effective_intervals_json"),
  },
  (t) => [
    check("initiative_user_time_days_source_check", sql`source IN ('sheet', 'supabase')`),
    primaryKey({ columns: [t.artDate, t.source, t.scopeId, t.userKey] }),
    // Backfill queues (114/116): partial, so only the pending rows are indexed.
    index("idx_initiative_user_time_days_net_pending")
      .on(t.source, t.artDate)
      .where(sql`net_seconds IS NULL`),
    index("idx_initiative_user_time_days_effective_pending")
      .on(t.source, t.artDate)
      .where(sql`net_effective_seconds IS NULL`),
  ],
);

// ---------------------------------------------------------------------------
// Wordle (112)
// ---------------------------------------------------------------------------

// The game shares the tracker DB with its own tables. Types mirror the SQLite
// DDL: play_date is a YYYY-MM-DD day, the JSON payloads stay TEXT (they are
// opaque blobs read whole, never queried by key).
export const attempts = tracker.table(
  "attempts",
  {
    email: text("email"),
    playDate: date("play_date", { mode: "string" }),
    guessesJson: text("guesses_json"),
    attemptsUsed: integer("attempts_used"),
    won: integer("won"),
    score: integer("score"),
    hintUsed: integer("hint_used").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [primaryKey({ columns: [t.email, t.playDate] })],
);

export const dailyWords = tracker.table("daily_words", {
  playDate: date("play_date", { mode: "string" }).primaryKey(),
  word: text("word").notNull(),
  hint: text("hint"),
});

export const hints = tracker.table(
  "hints",
  {
    email: text("email"),
    playDate: date("play_date", { mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [primaryKey({ columns: [t.email, t.playDate] })],
);

export const plays = tracker.table(
  "plays",
  {
    email: text("email"),
    playDate: date("play_date", { mode: "string" }),
    guessesJson: text("guesses_json"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [primaryKey({ columns: [t.email, t.playDate] })],
);

export const events = tracker.table("events", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  email: text("email"),
  playDate: date("play_date", { mode: "string" }),
  type: text("type"),
  detailJson: text("detail_json"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }),
});

export const players = tracker.table("players", {
  email: text("email").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }),
});

export const leagueMeta = tracker.table("league_meta", {
  key: text("key").primaryKey(),
  value: text("value"),
});

// ---------------------------------------------------------------------------
// Manual task loads (113)
// ---------------------------------------------------------------------------

// manual_load_profiles: which initiatives a person may load. Having a row IS
// the permission. team_owner lives HERE (not on the initiative) because it is
// per person: two people can share bu/track/activity with different owners.
export const manualLoadProfiles = tracker.table(
  "manual_load_profiles",
  {
    id: text("id").primaryKey(),
    personId: text("person_id").notNull(),
    teamOwner: text("team_owner").notNull(),
    bu: text("bu").notNull(),
    track: text("track").notNull(),
    activity: text("activity").notNull(),
    enabled: integer("enabled").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    unique("manual_load_profiles_person_scope_unique").on(t.personId, t.bu, t.track, t.activity),
    index("idx_manual_load_profiles_person").on(t.personId),
  ],
);

// manual_task_loads: the day's load plus its Google Sheets outbox in the SAME
// row (sync_status/sheet_row/attempts). client_event_id is the sheet's native
// idempotency key: a correction is relocated by that UUID, never by the cached
// sheet_row (the other writer can compact the sheet).
export const manualTaskLoads = tracker.table(
  "manual_task_loads",
  {
    id: text("id").primaryKey(),
    personId: text("person_id").notNull(),
    clientEventId: text("client_event_id").notNull().unique(),
    workDate: date("work_date", { mode: "string" }).notNull(),
    teamOwner: text("team_owner").notNull(),
    bu: text("bu").notNull(),
    track: text("track").notNull(),
    activity: text("activity").notNull(),
    quantity: integer("quantity").notNull(),
    found: integer("found"),
    notFound: integer("not_found"),
    hardMatch: integer("hard_match"),
    softMatch: integer("soft_match"),
    noMatch: integer("no_match"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
    syncStatus: text("sync_status").notNull().default("pending"),
    syncStartedAt: timestamp("sync_started_at", { withTimezone: true, mode: "string" }),
    syncAttempts: integer("sync_attempts").notNull().default(0),
    sheetRow: integer("sheet_row"),
    lastError: text("last_error"),
    syncedAt: timestamp("synced_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    unique("manual_task_loads_person_day_scope_unique").on(
      t.personId,
      t.workDate,
      t.bu,
      t.track,
      t.activity,
    ),
    index("idx_manual_task_loads_sync").on(t.syncStatus, t.updatedAt),
    index("idx_manual_task_loads_day").on(t.workDate),
  ],
);

// ---------------------------------------------------------------------------
// Runner bookkeeping (mirrors the libsql migration runner)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Ausencias proyectadas a la plataforma (121)
// ---------------------------------------------------------------------------

// person_platform_links: puente people.id <-> auth_custom.profiles.id.
// El UUID de plataforma solo existe hoy en initiative_deliveries.rpc_user_id
// (para quien entregó tareas) y en rpc_person_links (mapeo manual por
// username). Se resuelve una vez y se congela acá: sin esta fila no se puede
// escribir una ausencia en la tabla que consume la plataforma externa.
export const personPlatformLinks = tracker.table(
  "person_platform_links",
  {
    platformUserId: uuid("platform_user_id").primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    source: text("source").notNull(), // 'rpc_link' | 'email' | 'manual'
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [index("idx_ppl_person").on(t.personId)],
);

// ausencias_meta: registro del tracker de cada fila escrita en
// auth_custom.ausencias. `ausencia_id` NULL es "no se publicó" — el badge se
// deriva con LEFT JOIN contra la tabla real, nunca se guarda como bandera.
// `fecha_desde`/`fecha_hasta`/`razon` solo se llenan mientras no está
// publicada: sin eso la ausencia no tendría dónde existir.
//
// La tabla `auth_custom.ausencias` NO se declara acá a propósito: no es del
// tracker y un `drizzle-kit push/migrate` podría intentar crearla o alterarla.
// Se escribe siempre con SQL crudo (lib/db/repos/ausencias.ts).
export const ausenciasMeta = tracker.table(
  "ausencias_meta",
  {
    id: text("id").primaryKey(),
    ausenciaId: uuid("ausencia_id").unique(),
    source: text("source").notNull(), // 'manual' | 'peopleforce' | 'vacation'
    externalId: text("external_id").notNull(),
    platformUserId: uuid("platform_user_id"),
    personId: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    tipo: text("tipo").notNull(),
    status: text("status").notNull().default("active"), // active | cancelled
    lastError: text("last_error"),
    fechaDesde: date("fecha_desde", { mode: "string" }),
    fechaHasta: date("fecha_hasta", { mode: "string" }),
    razon: text("razon"),
    createdBy: text("created_by"),
    batchId: uuid("batch_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    unique("ausencias_meta_source_external").on(t.source, t.externalId),
    index("idx_ausencias_meta_person").on(t.personId, t.status),
    index("idx_ausencias_meta_batch").on(t.batchId),
    // CHECK: o está publicada (tiene ausencia_id) o guarda las fechas locales.
    check(
      "ausencias_meta_publish_check",
      sql`ausencia_id IS NOT NULL OR (fecha_desde IS NOT NULL AND fecha_hasta IS NOT NULL)`,
    ),
  ],
);

// productivity_hours_members: PM-managed allowlist for the "Horas de
// productividad" switch (S1/S12). The corporate email is the operator-facing
// key (the PM adds people by email); `person_id` is resolved at write time when
// the person exists. Revoking never deletes: `revoked_at` closes the membership
// and a partial unique index keeps one ACTIVE row per email, so history stays
// auditable and re-adding is a new row.
export const productivityHoursMembers = tracker.table(
  "productivity_hours_members",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    personId: text("person_id"),
    addedByUserId: text("added_by_user_id").notNull(),
    addedAt: timestamp("added_at", { withTimezone: true, mode: "string" }).notNull(),
    revokedByUserId: text("revoked_by_user_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    uniqueIndex("uniq_productivity_hours_members_active_email")
      .on(sql`lower(${t.email})`)
      .where(sql`${t.revokedAt} IS NULL`),
    index("idx_productivity_hours_members_person").on(t.personId),
  ],
);

// productivity_hours: declared busy intervals (S2/S14). One activation = one
// immutable row; `ended_at` NULL while open, closed by the person, by day end,
// by a PM revoke, or by the stale safety net. A partial unique index allows at
// most ONE open interval per person, so a double click or two tabs cannot
// declare overlapping state. The interval never crosses midnight: it is closed
// at 23:59:59 ART of `started_date`.
export const productivityHours = tracker.table(
  "productivity_hours",
  {
    id: text("id").primaryKey(),
    personId: text("person_id").notNull(),
    startedDate: date("started_date", { mode: "string" }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "string" }),
    closedReason: text("closed_reason"),
    source: text("source").notNull().default("self"),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
    voidedAt: timestamp("voided_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    check(
      "productivity_hours_closed_check",
      sql`ended_at IS NULL OR ended_at > started_at`,
    ),
    check(
      "productivity_hours_reason_check",
      sql`closed_reason IS NULL OR closed_reason IN ('user', 'auto_day_end', 'revoked', 'auto_stale')`,
    ),
    check(
      "productivity_hours_source_check",
      sql`source IN ('self', 'supervisor', 'pm')`,
    ),
    uniqueIndex("uniq_productivity_hours_open_person")
      .on(t.personId)
      .where(sql`ended_at IS NULL AND voided_at IS NULL`),
    index("idx_productivity_hours_person_date").on(t.personId, t.startedDate),
  ],
);

export const teamRunnerRuns = tracker.table(
  "team_runner_runs",
  {
    id: text("id").primaryKey(),
    playerKey: text("player_key").notNull(),
    playerName: text("player_name").notNull(),
    score: integer("score").notNull(),
    runKey: text("run_key").notNull(),
    playedDate: text("played_date").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("uniq_team_runner_runs_run_key").on(t.runKey),
    index("idx_team_runner_runs_score").on(t.score),
    index("idx_team_runner_runs_player").on(t.playerKey),
  ],
);

// schema_migrations: applied .sql files (lib/db/migrate.ts).
export const schemaMigrations = tracker.table("schema_migrations", {
  version: text("version").primaryKey(),
  appliedAt: timestamp("applied_at", { withTimezone: true, mode: "string" }).notNull(),
});

// seed_runs: idempotency log for app seeds (025).
export const seedRuns = tracker.table("seed_runs", {
  name: text("name").primaryKey(),
  appliedAt: timestamp("applied_at", { withTimezone: true, mode: "string" }).notNull(),
});

// Re-exported for exhaustive checks: every migration must create all of these
// as `tracker.<name>`. Bare (unqualified) names on purpose — this list is the
// vocabulary the raw SQL in lib/ is checked against, and raw SQL must stay
// unqualified because it relies on the session `search_path`.
export const syncState = tracker.table("sync_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  // Transient rows (leases, cursors) carry a TTL; a daily cleanup drops them.
  // Durable markers (last_full_sync_day:<schema_id>) keep it NULL.
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
});

export const TABLE_NAMES = [
  "users",
  "people",
  "members",
  "tasks",
  "task_sheet_members",
  "task_daily_stats",
  "task_sheet_rows",
  "task_day_first_rows",
  "task_sheet_derived",
  "task_hourly_starts",
  "task_goals",
  "feedback",
  "snippets",
  "check_ins",
  "tracking_records",
  "tracking_tasks",
  "tracking_evaluations",
  "attendance",
  "attendance_justifications",
  "reprimands",
  "time_off",
  "boards",
  "notifications",
  "notification_prefs",
  "task_groups",
  "task_group_members",
  "holidays",
  "holidays_cache_meta",
  "holiday_removals",
  "vacation_requests",
  "vacation_blocks",
  "vacation_user_config",
  "vacation_supervisor_requests",
  "vacation_supervisor_blocks",
  "vacation_supervisor_config",
  "initiatives",
  "initiative_delivery_daily",
  "initiative_user_metrics",
  "initiative_delivery_projection",
  "seguimiento_prefs",
  "rpc_person_links",
  "slack_assign_greeted",
  "peopleforce_leaves",
  "peopleforce_sync_meta",
  "peopleforce_unmatched",
  "peopleforce_leave_cancellations",
  "weekend_polls",
  "weekend_poll_reactions",
  "weekend_assignments",
  "weekend_quotas",
  "weekend_channels",
  "slack_person_links",
  "weekend_manual_candidates",
  "weekend_drafts",
  "weekend_sync_requests",
  "weekend_board_state",
  "ingest_jobs",
  "daily_guardia_fun_facts",
  "daily_guardia_posts",
  "person_meetings",
  "gap_justifications",
  "gap_excess_buckets",
  "task_bank",
  "task_assignments",
  "task_open_events",
  "login_logs",
  "api_tokens",
  "api_feedback_requests",
  "task_recompute_queue",
  "employee_warning_meta",
  "employee_login_days",
  "employee_late_warning_logs",
  "captcha_tasks",
  "captcha_sync_state",
  "captcha_email_links",
  "captcha_user_day_stats",
  "captcha_bot_config",
  "captcha_bot_templates",
  "captcha_bot_messages",
  "initiative_user_time_days",
  "attempts",
  "daily_words",
  "hints",
  "plays",
  "events",
  "players",
  "league_meta",
  "manual_load_profiles",
  "manual_task_loads",
  "schema_migrations",
  "seed_runs",
  "sync_state",
  "person_platform_links",
  "ausencias_meta",
  "productivity_hours_members",
  "productivity_hours",
  "team_runner_runs",
] as const;
