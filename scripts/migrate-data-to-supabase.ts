/**
 * Copies every DATA table from the libsql SOURCE into the Postgres target via
 * Drizzle.
 *
 * SOURCE (env-driven):
 *   - `TURSO_DATABASE_URL` (+ `TURSO_AUTH_TOKEN`): the production database,
 *     opened READ-ONLY. This script never writes back to it.
 *   - otherwise: a snapshot COPY of the local `data/tracker.db` (the live file
 *     is never opened for reading), which is what a rehearsal uses.
 *
 * - Parent-first order (respects FKs, including the >63-char truncated FK
 *   name on vacation_supervisor_blocks — verified separately below).
 * - Bulk load: one transaction and 1000-row chunks per table, with
 *   `synchronous_commit=off` for that transaction. A failed table rolls back
 *   whole, so a half-copied table cannot happen.
 * - Idempotent: every table has a PK/unique target, so re-runs are
 *   ON CONFLICT DO NOTHING no-ops (the script asserts from the snapshot
 *   that no table lacks unique, and reports any that does).
 * - Parity: prints sqlite vs pg-before vs pg-after per table. This is a COUNT
 *   check only; the value-level 1:1 proof is `scripts/verify-data-parity.ts`.
 *
 * Reads .env.local on its own; only env var NAMES appear in output.
 * Usage:
 *   npx tsx scripts/migrate-data-to-supabase.ts
 *   npx tsx scripts/migrate-data-to-supabase.ts --only=users,people,members
 *   npx tsx scripts/migrate-data-to-supabase.ts --skip=initiative_deliveries,task_sheet_rows
 *   npx tsx scripts/migrate-data-to-supabase.ts --dry-run   (counts only, no writes)
 * Exit codes: 0 = parity on every table, 1 = failures/mismatches, 2 = blocked.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type Client } from "@libsql/client";
import { count, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { getDrizzleDb, closeDrizzle, type DrizzleDb } from "../lib/db/drizzle";
import { TRACKER_SCHEMA } from "../lib/db/env";
import { recomputeInitiativeGapStatsForDatesDrizzle } from "../lib/db/repos/initiatives-drizzle";
import * as schema from "../lib/db/drizzle-schema";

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

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const num0 = (v: unknown, fallback = 0): number =>
  v === null || v === undefined ? fallback : Number(v);
/**
 * Integer target fed by a SQLite column declared INTEGER.
 *
 * SQLite is dynamically typed: an INTEGER column happily stores a REAL (the
 * real data has `bache_seconds = 20756.212...` and `sum_valid_duration =
 * 29822.49...`), but Postgres enforces the declared type and rejects the row.
 * The declared contract is integer, so the copy ROUNDS to the nearest unit
 * instead of failing the cutover or widening the column.
 */
const int0 = (v: unknown, fallback = 0): number =>
  v === null || v === undefined ? fallback : Math.round(Number(v));

type TableSpec = {
  /** sqlite table name (= Supabase table name). */
  name: string
  /** drizzle table object. */
  table: PgTable
  /** conflict target columns for idempotent re-runs. */
  target: unknown[]
  /** maps one sqlite row to a Drizzle insert value. */
  map: (row: Row) => Record<string, unknown>;
};

/** sqlite_name -> drizzle export name (task_sheet_members -> taskSheetMembers). */
function tableObjectName(sqliteName: string): string {
  return sqliteName
    .split("_")
    .map((part, i) => (i === 0 ? part : part[0].toUpperCase() + part.slice(1)))
    .join("");
}

function T(sqliteName: string): PgTable {
  return (schema as unknown as Record<string, PgTable>)[tableObjectName(sqliteName)];
}

function C(tableName: string, ...cols: string[]): unknown[] {
  const obj = (schema as unknown as Record<string, Record<string, unknown>>)[
    tableObjectName(tableName)
  ];
  return cols.map((c) => obj[c]);
}

async function pgCount(db: DrizzleDb, table: PgTable): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(table as never);
  return Number((rows[0] as unknown as { n: number })?.n ?? 0);
}

async function main(): Promise<void> {
  loadLocalEnv();
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED — missing SUPABASE_DB_URL or DATABASE_URL in .env.local");
    process.exit(2);
  }
  const args = process.argv.slice(2);
  const only = new Set(
    (args.find((a) => a.startsWith("--only="))?.slice("--only=".length) ?? "").split(",").filter(Boolean),
  );
  const skip = new Set(
    (args.find((a) => a.startsWith("--skip="))?.slice("--skip=".length) ?? "").split(",").filter(Boolean),
  );
  const dryRun = args.includes("--dry-run");

  // SOURCE: production Turso when TURSO_DATABASE_URL is set, otherwise the local
  // replica (needed for a rehearsal). Reading remote is READ-ONLY and the only
  // network call this script makes; nothing is ever written back to Turso.
  const remote = process.env.TURSO_DATABASE_URL;
  let lite: Client;
  if (remote) {
    lite = createClient({ url: remote, authToken: process.env.TURSO_AUTH_TOKEN });
    console.log(`SOURCE — Turso remoto (${remote.replace(/\/\/[^@]*@/, "//***@").split("?")[0]})`);
  } else {
    // Snapshot copy of the LOCAL file: the live data/tracker.db is never opened.
    const source = join(process.cwd(), "data", "tracker.db");
    if (!existsSync(source) || statSync(source).size === 0) {
      console.error("BLOCKED — data/tracker.db is missing or empty, and TURSO_DATABASE_URL is not set.");
      process.exit(2);
    }
    mkdirSync(join(tmpdir(), "tracker-migrate"), { recursive: true });
    const snapshot = join(tmpdir(), "tracker-migrate", `tracker-snapshot-${Date.now()}.db`);
    copyFileSync(source, snapshot);
    console.log(`SNAPSHOT — local data/tracker.db copied (${statSync(snapshot).size} bytes), reading the copy.`);
    lite = createClient({ url: `file:${snapshot}` });
  }

  // Parent-first (FK-safe) order.
  const specs: TableSpec[] = [
    { name: "users", table: T("users"), target: C("users", "id"), map: (r) => ({
      id: str(r.id), username: str(r.username), passwordHash: str(r.password_hash),
      role: str(r.role) ?? "supervisor", celula: str(r.celula), slackEmail: str(r.slack_email),
      createdAt: str(r.created_at),
    }) },
    { name: "people", table: T("people"), target: C("people", "id"), map: (r) => ({
      id: str(r.id), canonicalName: str(r.canonical_name), displayName: str(r.display_name),
      createdAt: str(r.created_at), googleSub: str(r.google_sub), googleEmail: str(r.google_email),
      emailVerified: num(r.email_verified), givenName: str(r.given_name), familyName: str(r.family_name),
      picture: str(r.picture), hd: str(r.hd), locale: str(r.locale),
      googleRefreshToken: str(r.google_refresh_token), googleCalendarLinkedAt: str(r.google_calendar_linked_at),
    }) },
    { name: "members", table: T("members"), target: C("members", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), name: str(r.name), role: str(r.role) ?? "",
      displayColor: str(r.display_color) ?? "#0a84ff", status: str(r.status) ?? "active",
      joinedAt: str(r.joined_at), notes: str(r.notes), checkinFreqDays: num0(r.checkin_freq_days, 30),
      lastCheckinAt: str(r.last_checkin_at), nextCheckinAt: str(r.next_checkin_at), personId: str(r.person_id),
    }) },
    { name: "tasks", table: T("tasks"), target: C("tasks", "id"), map: (r) => ({
      id: str(r.id), createdBy: str(r.created_by) ?? "user-admin", title: str(r.title),
      description: str(r.description), priority: str(r.priority) ?? "medium", status: str(r.status) ?? "queued",
      dueDate: str(r.due_date), completedAt: str(r.completed_at), sheetUrl: str(r.sheet_url),
      lastSyncedAt: str(r.last_synced_at), lastSyncError: str(r.last_sync_error),
      gapThresholdSeconds: num0(r.gap_threshold_seconds, 120), archivedAt: str(r.archived_at),
      sheetColumnMap: str(r.sheet_column_map), sheetCsvHash: str(r.sheet_csv_hash), createdAt: str(r.created_at),
      // 081/091: NOT NULL with a column DEFAULT, so the schema default is the
      // only fallback (the sqlite row always carries a value after migration).
      maxGapToleranceSeconds: num0(r.max_gap_tolerance_seconds, 120),
      sheetContentVersion: num0(r.sheet_content_version),
    }) },
    { name: "initiatives", table: T("initiatives"), target: C("initiatives", "schemaId"), map: (r) => ({
      schemaId: str(r.schema_id), name: str(r.name), teamOwner: str(r.team_owner), bu: str(r.bu),
      track: str(r.track), createdAt: str(r.created_at), updatedAt: str(r.updated_at),
      // 085: max_gap_tolerance_seconds is NOT NULL DEFAULT 120; archived_at is
      // NULL = active, so a NULL value MUST travel as NULL (never a guess).
      maxGapToleranceSeconds: num0(r.max_gap_tolerance_seconds, 120),
      archivedAt: str(r.archived_at),
    }) },
    { name: "holidays", table: T("holidays"), target: C("holidays", "date"), map: (r) => ({
      date: str(r.date), name: str(r.name), type: str(r.type) ?? "feriado", source: str(r.source) ?? "api",
    }) },
    { name: "holidays_cache_meta", table: T("holidays_cache_meta"), target: C("holidays_cache_meta", "key"), map: (r) => ({
      key: str(r.key), value: str(r.value),
    }) },
    { name: "holiday_removals", table: T("holiday_removals"), target: C("holiday_removals", "date"), map: (r) => ({
      date: str(r.date), removedAt: str(r.removed_at),
    }) },
    { name: "task_bank", table: T("task_bank"), target: C("task_bank", "id"), map: (r) => ({
      id: str(r.id), title: str(r.title), link: str(r.link), description: str(r.description),
      scope: str(r.scope), createdBy: str(r.created_by), createdAt: str(r.created_at),
      updatedAt: str(r.updated_at), position: num0(r.position),
    }) },
    { name: "task_sheet_members", table: T("task_sheet_members"), target: C("task_sheet_members", "taskId", "memberId"), map: (r) => ({
      taskId: str(r.task_id), memberId: str(r.member_id), sheetUser: str(r.sheet_user),
    }) },
    { name: "task_daily_stats", table: T("task_daily_stats"), target: C("task_daily_stats", "taskId", "memberId", "date", "result"), map: (r) => ({
      taskId: str(r.task_id), memberId: str(r.member_id), date: str(r.date), result: str(r.result),
      count: num0(r.count), avgElapsedSeconds: num(r.avg_elapsed_seconds),
      minElapsedSeconds: num(r.min_elapsed_seconds), maxElapsedSeconds: num(r.max_elapsed_seconds),
      rowsWithElapsed: num0(r.rows_with_elapsed), totalGapSeconds: num0(r.total_gap_seconds),
      maxGapSeconds: num0(r.max_gap_seconds), gapCount: num0(r.gap_count),
      coverageStart: str(r.coverage_start), coverageEnd: str(r.coverage_end),
      gapWindowsJson: str(r.gap_windows_json),
    }) },
    // No id: GENERATED ALWAYS AS IDENTITY assigns it; the 5-column unique
    // target (idx_sheet_rows_unique) keeps re-runs idempotent.
    { name: "task_sheet_rows", table: T("task_sheet_rows"), target: C("task_sheet_rows", "taskId", "memberId", "date", "result", "sortOrder"), map: (r) => ({
      taskId: str(r.task_id), memberId: str(r.member_id), date: str(r.date), result: str(r.result),
      timestampStart: str(r.timestamp_start), timestampEnd: str(r.timestamp_end),
      elapsedSeconds: num(r.elapsed_seconds), sortOrder: num0(r.sort_order),
      detailJson: str(r.detail_json), offeringAttValorDecision: str(r.offering_att_valor_decision),
      rivalAttValorDecision: str(r.rival_att_valor_decision),
      productId: str(r.product_id)?.trim() || null,
    }) },
    { name: "task_day_first_rows", table: T("task_day_first_rows"), target: C("task_day_first_rows", "taskId", "memberId", "date"), map: (r) => ({
      taskId: str(r.task_id), memberId: str(r.member_id), date: str(r.date),
      timestampStart: str(r.timestamp_start), timestampEnd: str(r.timestamp_end),
      elapsedSeconds: num(r.elapsed_seconds), result: str(r.result), updatedAt: str(r.updated_at),
    }) },
    { name: "task_sheet_derived", table: T("task_sheet_derived"), target: C("task_sheet_derived", "taskId"), map: (r) => ({
      taskId: str(r.task_id), payload: str(r.payload),
      gapThresholdSeconds: num0(r.gap_threshold_seconds, 120), computedAt: str(r.computed_at),
    }) },
    // Precomputed per-hour "starts" histogram (075), read by analytics.ts
    // (ritmo por hora) from the persisted aggregate — not re-derived on
    // Postgres, so the rows are copied as-is.
    { name: "task_hourly_starts", table: T("task_hourly_starts"), target: C("task_hourly_starts", "taskId", "memberId", "date", "hour"), map: (r) => ({
      taskId: str(r.task_id), memberId: str(r.member_id), date: str(r.date),
      hour: num0(r.hour), starts: num0(r.starts),
    }) },
    { name: "task_goals", table: T("task_goals"), target: C("task_goals", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), taskId: str(r.task_id), name: str(r.name),
      target: num0(r.target), type: str(r.type), status: str(r.status) ?? "active",
      memberIds: str(r.member_ids) ?? "[]", startDate: str(r.start_date), endDate: str(r.end_date),
      createdAt: str(r.created_at),
    }) },
    { name: "feedback", table: T("feedback"), target: C("feedback", "id"), map: (r) => ({
      id: str(r.id), memberId: str(r.member_id), rating: num0(r.rating), content: str(r.content),
      category: str(r.category), createdAt: str(r.created_at), createdSequence: num(r.created_sequence),
      userId: str(r.user_id),
    }) },
    { name: "snippets", table: T("snippets"), target: C("snippets", "id"), map: (r) => ({
      id: str(r.id), title: str(r.title), description: str(r.description), content: str(r.content),
      usageCount: num0(r.usage_count), lastUsedAt: str(r.last_used_at), createdAt: str(r.created_at),
      createdSequence: num(r.created_sequence), lastUsedSequence: num(r.last_used_sequence),
      userId: str(r.user_id),
    }) },
    { name: "check_ins", table: T("check_ins"), target: C("check_ins", "id"), map: (r) => ({
      id: str(r.id), memberId: str(r.member_id), checkinDate: str(r.checkin_date),
      semaphore: str(r.semaphore), note: str(r.note), createdAt: str(r.created_at), userId: str(r.user_id),
    }) },
    { name: "tracking_records", table: T("tracking_records"), target: C("tracking_records", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), memberId: str(r.member_id), rating: num(r.rating),
      contentHtml: str(r.content_html), recordDate: str(r.record_date), createdAt: str(r.created_at),
      createdSequence: num0(r.created_sequence), updatedAt: str(r.updated_at),
    }) },
    { name: "tracking_tasks", table: T("tracking_tasks"), target: C("tracking_tasks", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), recordId: str(r.record_id), title: str(r.title),
      description: str(r.description), progress: num0(r.progress), createdAt: str(r.created_at),
    }) },
    { name: "tracking_evaluations", table: T("tracking_evaluations"), target: C("tracking_evaluations", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), recordId: str(r.record_id), areaId: str(r.area_id),
      score: num0(r.score), maxScore: num0(r.max_score, 5), weight: num0(r.weight, 1),
      createdAt: str(r.created_at),
    }) },
    { name: "attendance", table: T("attendance"), target: C("attendance", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), memberId: str(r.member_id), date: str(r.date),
      markedAt: str(r.marked_at), createdAt: str(r.created_at),
    }) },
    { name: "time_off", table: T("time_off"), target: C("time_off", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), memberId: str(r.member_id),
      startDate: str(r.start_date), endDate: str(r.end_date), type: str(r.type),
      status: str(r.status) ?? "pending", note: str(r.note), createdAt: str(r.created_at),
    }) },
    { name: "boards", table: T("boards"), target: C("boards", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), name: str(r.name), sceneJson: str(r.scene_json) ?? "{}",
      createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    }) },
    { name: "notifications", table: T("notifications"), target: C("notifications", "id"), map: (r) => ({
      id: str(r.id), recipientUserId: str(r.recipient_user_id), recipientRole: str(r.recipient_role),
      type: str(r.type), severity: str(r.severity), metadata: str(r.metadata) ?? "{}",
      uniqueKey: str(r.unique_key), readAt: str(r.read_at), createdAt: str(r.created_at),
    }) },
    { name: "notification_prefs", table: T("notification_prefs"), target: C("notification_prefs", "userId"), map: (r) => ({
      userId: str(r.user_id), prefsJson: str(r.prefs_json) ?? "{}", updatedAt: str(r.updated_at),
    }) },
    // Per-user seguimiento view (080): schemas_json is the ordered pills list.
    { name: "seguimiento_prefs", table: T("seguimiento_prefs"), target: C("seguimiento_prefs", "userId"), map: (r) => ({
      userId: str(r.user_id), schemasJson: str(r.schemas_json) ?? "[]", updatedAt: str(r.updated_at),
    }) },
    { name: "task_groups", table: T("task_groups"), target: C("task_groups", "id"), map: (r) => ({
      id: str(r.id), name: str(r.name), ownerUserId: str(r.owner_user_id), createdAt: str(r.created_at),
    }) },
    { name: "task_group_members", table: T("task_group_members"), target: C("task_group_members", "id"), map: (r) => ({
      id: str(r.id), groupId: str(r.group_id), personId: str(r.person_id), createdAt: str(r.created_at),
    }) },
    { name: "vacation_requests", table: T("vacation_requests"), target: C("vacation_requests", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), memberId: str(r.member_id), celula: str(r.celula),
      startDate: str(r.start_date), endDate: str(r.end_date), blocks: num0(r.blocks),
      statusSupervisor: str(r.status_supervisor) ?? "pending", statusPm: str(r.status_pm) ?? "pending",
      rejectionReason: str(r.rejection_reason), cancelledAt: str(r.cancelled_at),
      createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    }) },
    { name: "vacation_blocks", table: T("vacation_blocks"), target: C("vacation_blocks", "requestId", "startDate"), map: (r) => ({
      requestId: str(r.request_id), startDate: str(r.start_date), endDate: str(r.end_date),
      exclEnd: str(r.excl_end),
    }) },
    { name: "vacation_user_config", table: T("vacation_user_config"), target: C("vacation_user_config", "memberId"), map: (r) => ({
      memberId: str(r.member_id), seniorityYears: num0(r.seniority_years),
      maxBlocks: num0(r.max_blocks, 2), updatedBy: str(r.updated_by), updatedAt: str(r.updated_at),
    }) },
    { name: "vacation_supervisor_requests", table: T("vacation_supervisor_requests"), target: C("vacation_supervisor_requests", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), celula: str(r.celula),
      status: str(r.status) ?? "pending", cancelledAt: str(r.cancelled_at),
      createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    }) },
    { name: "vacation_supervisor_blocks", table: T("vacation_supervisor_blocks"), target: C("vacation_supervisor_blocks", "requestId", "startDate"), map: (r) => ({
      requestId: str(r.request_id), startDate: str(r.start_date), endDate: str(r.end_date),
      exclEnd: str(r.excl_end),
    }) },
    { name: "vacation_supervisor_config", table: T("vacation_supervisor_config"), target: C("vacation_supervisor_config", "userId"), map: (r) => ({
      userId: str(r.user_id), maxBlocks: num0(r.max_blocks, 2), updatedBy: str(r.updated_by),
      updatedAt: str(r.updated_at),
    }) },
    // `initiative_deliveries` ya no se copia: el crudo se lee de la RPC de la
    // plataforma y no se persiste. Los agregados de abajo son lo que se migra.
    // Platform aggregates (077 + 103/104/105/106). Populated on the libsql side
    // by the boot backfill (backfillDeliveryDaily / backfillSheetUserTimeDays),
    // which has NO Postgres counterpart — copied here as-is so /analytics reads
    // the same historical aggregates on Supabase. `sum_duration` is a REAL.
    { name: "initiative_delivery_daily", table: T("initiative_delivery_daily"), target: C("initiative_delivery_daily", "artDate", "schemaId", "rpcUsername"), map: (r) => ({
      artDate: str(r.art_date), schemaId: str(r.schema_id), rpcUsername: str(r.rpc_username),
      doneCount: num0(r.done_count), retryCount: num0(r.retry_count), sumDuration: num0(r.sum_duration),
      rpcFullName: str(r.rpc_full_name), lastSubmittedAt: str(r.last_submitted_at),
      firstStartAt: str(r.first_start_at), sumValidDuration: num(r.sum_valid_duration),
    }) },
    { name: "initiative_user_time_days", table: T("initiative_user_time_days"), target: C("initiative_user_time_days", "artDate", "source", "scopeId", "userKey"), map: (r) => ({
      artDate: str(r.art_date), source: str(r.source), scopeId: str(r.scope_id), userKey: str(r.user_key),
      unionSeconds: num0(r.union_seconds), intervalsJson: str(r.intervals_json), computedAt: str(r.computed_at),
      // 114/116: without these the copy left the net/effective aggregates NULL
      // on Postgres and every historical read fell back to re-deriving them
      // (or read nothing at all).
      netSeconds: num(r.net_seconds), netIntervalsJson: str(r.net_intervals_json),
      effectiveUnionSeconds: num(r.effective_union_seconds), effectiveIntervalsJson: str(r.effective_intervals_json),
      netEffectiveSeconds: num(r.net_effective_seconds), netEffectiveIntervalsJson: str(r.net_effective_intervals_json),
    }) },
    // Same rule as initiative_delivery_daily above: the aggregates/projection
    // below are populated on the libsql side by JS folds and the projection
    // refresh, none of which has a Postgres counterpart. Copied as-is so the
    // historical rows the UI reads survive the cutover. The dirty marker
    // travels WITH its projection: without it a reader would trust a possibly
    // stale projection instead of falling back to the raw delivery rows.
    { name: "initiative_user_metrics", table: T("initiative_user_metrics"), target: C("initiative_user_metrics", "initiativeId", "userKey"), map: (r) => ({
      initiativeId: str(r.initiative_id), userKey: str(r.user_key), source: str(r.source),
      tasksDone: num0(r.tasks_done), sumTaskSeconds: num0(r.sum_task_seconds),
      avgTaskSeconds: num0(r.avg_task_seconds), bacheSeconds: num0(r.bache_seconds),
      bacheDays: num0(r.bache_days), avgBacheSeconds: num0(r.avg_bache_seconds),
      computedAt: str(r.computed_at),
    }) },
    { name: "initiative_delivery_projection", table: T("initiative_delivery_projection"), target: C("initiative_delivery_projection", "artDate", "schemaId", "rpcUsername", "chunkIndex"), map: (r) => ({
      artDate: str(r.art_date), schemaId: str(r.schema_id), rpcUsername: str(r.rpc_username),
      chunkIndex: num0(r.chunk_index), eventCount: num0(r.event_count), eventsJson: str(r.events_json),
    }) },
    { name: "rpc_person_links", table: T("rpc_person_links"), target: C("rpc_person_links", "rpcUsername"), map: (r) => ({
      rpcUsername: str(r.rpc_username), personId: str(r.person_id), createdBy: str(r.created_by),
      createdAt: str(r.created_at),
    }) },
    { name: "slack_assign_greeted", table: T("slack_assign_greeted"), target: C("slack_assign_greeted", "personId", "date"), map: (r) => ({
      personId: str(r.person_id), date: str(r.date), followups: num0(r.followups),
      updatedAt: str(r.updated_at),
    }) },
    { name: "peopleforce_leaves", table: T("peopleforce_leaves"), target: C("peopleforce_leaves", "id"), map: (r) => ({
      id: str(r.id), personId: str(r.person_id), memberId: str(r.member_id),
      leaveType: str(r.leave_type), startsOn: str(r.starts_on), endsOn: str(r.ends_on),
      halfDay: str(r.half_day), official: num0(r.official, 1), employeeEmail: str(r.employee_email),
      employeeName: str(r.employee_name), comment: str(r.comment),
      approvalsJson: str(r.approvals_json) ?? "[]", attachmentsJson: str(r.attachments_json) ?? "[]",
      createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    }) },
    { name: "peopleforce_sync_meta", table: T("peopleforce_sync_meta"), target: C("peopleforce_sync_meta", "key"), map: (r) => ({
      key: str(r.key), value: str(r.value),
    }) },
    { name: "peopleforce_unmatched", table: T("peopleforce_unmatched"), target: C("peopleforce_unmatched", "id"), map: (r) => ({
      id: str(r.id), employeeName: str(r.employee_name), email: str(r.email),
      leaveType: str(r.leave_type), startsOn: str(r.starts_on), endsOn: str(r.ends_on),
      createdAt: str(r.created_at),
    }) },
    { name: "person_meetings", table: T("person_meetings"), target: C("person_meetings", "id"), map: (r) => ({
      id: str(r.id), personId: str(r.person_id), googleEventId: str(r.google_event_id),
      title: str(r.title), start: str(r.start), end: str(r.end), dateArt: str(r.date_art),
      status: str(r.status) ?? "confirmed", createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    }) },
    { name: "login_logs", table: T("login_logs"), target: C("login_logs", "id"), map: (r) => ({
      id: str(r.id), personId: str(r.person_id), email: str(r.email), loggedInAt: str(r.logged_in_at),
      ip: str(r.ip), location: str(r.location), userAgent: str(r.user_agent), matched: num0(r.matched),
      // IP intel (migration 108): without these 11 columns the copy silently
      // dropped every VPN/proxy verdict, which is exactly the geo/risk history
      // the supervisor alert reads.
      ipCountry: str(r.ip_country), ipAsn: str(r.ip_asn), ipOrg: str(r.ip_org),
      ipIsVpn: num(r.ip_is_vpn), ipIsProxy: num(r.ip_is_proxy), ipVerdict: str(r.ip_verdict),
      ipScore: num(r.ip_score), ipConfidence: num(r.ip_confidence), ipSignals: str(r.ip_signals),
      ipRequestId: str(r.ip_request_id), ipRisk: str(r.ip_risk),
    }) },
    // Late-warning feature (096). employee_warning_meta is the rollout KV;
    // employee_login_days is one first-login per (person, ART day) and
    // employee_late_warning_logs is one warning per (person, week).
    { name: "employee_warning_meta", table: T("employee_warning_meta"), target: C("employee_warning_meta", "key"), map: (r) => ({
      key: str(r.key), value: str(r.value),
    }) },
    { name: "employee_login_days", table: T("employee_login_days"), target: C("employee_login_days", "personId", "localDate"), map: (r) => ({
      personId: str(r.person_id), localDate: str(r.local_date), weekStart: str(r.week_start),
      firstAt: str(r.first_at), loginLogId: str(r.login_log_id), state: str(r.state), reason: str(r.reason),
    }) },
    { name: "employee_late_warning_logs", table: T("employee_late_warning_logs"), target: C("employee_late_warning_logs", "id"), map: (r) => ({
      id: str(r.id), personId: str(r.person_id), weekStart: str(r.week_start), localDate: str(r.local_date),
      firstAt: str(r.first_at), personName: str(r.person_name), email: str(r.email), celula: str(r.celula),
      weeklyCount: num0(r.weekly_count), message: str(r.message), status: str(r.status), error: str(r.error),
      channel: str(r.channel), slackTs: str(r.slack_ts), attemptedAt: str(r.attempted_at),
      completedAt: str(r.completed_at),
    }) },
    // Captcha seguimiento (098/099/100). `created_at`/`claimed_at`/
    // `completed_at` are the provider's float epoch SECONDS (REAL) — copied as
    // numbers, never reinterpreted. `art_date` stays TEXT (may be '').
    { name: "captcha_tasks", table: T("captcha_tasks"), target: C("captcha_tasks", "id"), map: (r) => ({
      id: str(r.id), phoneId: str(r.phone_id), host: str(r.host), provider: str(r.provider),
      completionReason: str(r.completion_reason) ?? "unknown", completedBy: str(r.completed_by) ?? "",
      createdAt: num(r.created_at), claimedAt: num(r.claimed_at), completedAt: num(r.completed_at),
      artDate: str(r.art_date) ?? "", fetchedAt: str(r.fetched_at), rawJson: str(r.raw_json) ?? "{}",
    }) },
    { name: "captcha_sync_state", table: T("captcha_sync_state"), target: C("captcha_sync_state", "artDate"), map: (r) => ({
      artDate: str(r.art_date), sessionCookie0: str(r.session_cookie_0), sessionCookie1: str(r.session_cookie_1),
      updatedBy: str(r.updated_by), updatedAt: str(r.updated_at), lastTickAt: str(r.last_tick_at),
      lastStatus: str(r.last_status), lastFetched: num0(r.last_fetched), lastInserted: num0(r.last_inserted),
    }) },
    { name: "captcha_email_links", table: T("captcha_email_links"), target: C("captcha_email_links", "email"), map: (r) => ({
      email: str(r.email), personId: str(r.person_id), createdBy: str(r.created_by), createdAt: str(r.created_at),
    }) },
    { name: "captcha_bot_config", table: T("captcha_bot_config"), target: C("captcha_bot_config", "id"), map: (r) => ({
      id: str(r.id), channelId: str(r.channel_id), enabled: num0(r.enabled, 1),
      pendingThreshold: num0(r.pending_threshold, 10), pendingAbove: num0(r.pending_above),
      weekdayTemporal: str(r.weekday_temporal) ?? "11:15", weekdayCierre: str(r.weekday_cierre) ?? "17:00",
      saturdayCut: str(r.saturday_cut) ?? "12:00", updatedBy: str(r.updated_by), updatedAt: str(r.updated_at),
    }) },
    { name: "captcha_bot_templates", table: T("captcha_bot_templates"), target: C("captcha_bot_templates", "id"), map: (r) => ({
      id: str(r.id), kind: str(r.kind), body: str(r.body), createdBy: str(r.created_by),
      createdAt: str(r.created_at), updatedAt: str(r.updated_at),
    }) },
    { name: "captcha_bot_messages", table: T("captcha_bot_messages"), target: C("captcha_bot_messages", "id"), map: (r) => ({
      id: str(r.id), kind: str(r.kind), slot: str(r.slot), templateId: str(r.template_id),
      text: str(r.text), channelId: str(r.channel_id), status: str(r.status), error: str(r.error),
      createdAt: str(r.created_at),
    }) },
    { name: "task_assignments", table: T("task_assignments"), target: C("task_assignments", "id"), map: (r) => ({
      id: str(r.id), taskId: str(r.task_id), personId: str(r.person_id), assignDate: str(r.assign_date),
      assignedBy: str(r.assigned_by), linkSnapshot: str(r.link_snapshot), createdAt: str(r.created_at),
      position: num0(r.position),
    }) },
    { name: "task_open_events", table: T("task_open_events"), target: C("task_open_events", "id"), map: (r) => ({
      id: str(r.id), assignmentId: str(r.assignment_id), openedAt: str(r.opened_at),
      ip: str(r.ip), userAgent: str(r.user_agent),
    }) },
    { name: "weekend_polls", table: T("weekend_polls"), target: C("weekend_polls", "id"), map: (r) => ({
      id: str(r.id), channelId: str(r.channel_id), messageTs: str(r.message_ts),
      saturdayDate: str(r.saturday_date), sundayDate: str(r.sunday_date),
      // 093: optional best-effort third date; NULL when the poll text had none.
      extraDate: str(r.extra_date),
      // 119: full ISO day list (up to 5 days). NULL = legacy poll.
      daysJson: str(r.days_json), rawText: str(r.raw_text),
      scannedAt: str(r.scanned_at),
    }) },
    { name: "weekend_poll_reactions", table: T("weekend_poll_reactions"), target: C("weekend_poll_reactions", "id"), map: (r) => ({
      id: str(r.id), pollId: str(r.poll_id), slackUserId: str(r.slack_user_id), personId: str(r.person_id),
      dayChoice: str(r.day_choice), availableDays: str(r.available_days), conflict: num0(r.conflict),
      createdAt: str(r.created_at),
    }) },
    { name: "weekend_assignments", table: T("weekend_assignments"), target: C("weekend_assignments", "id"), map: (r) => ({
      id: str(r.id), date: str(r.date), personId: str(r.person_id), createdBy: str(r.created_by),
      createdAt: str(r.created_at), isOnDuty: num0(r.is_on_duty),
    }) },
    { name: "weekend_quotas", table: T("weekend_quotas"), target: C("weekend_quotas", "date"), map: (r) => ({
      date: str(r.date), slots: num0(r.slots),
    }) },
    { name: "weekend_channels", table: T("weekend_channels"), target: C("weekend_channels", "celula"), map: (r) => ({
      celula: str(r.celula), channelId: str(r.channel_id), updatedAt: str(r.updated_at),
    }) },
    { name: "weekend_manual_candidates", table: T("weekend_manual_candidates"), target: C("weekend_manual_candidates", "id"), map: (r) => ({
      id: str(r.id), celula: str(r.celula), personId: str(r.person_id), dayChoice: str(r.day_choice),
      createdBy: str(r.created_by), createdAt: str(r.created_at),
    }) },
    { name: "weekend_drafts", table: T("weekend_drafts"), target: C("weekend_drafts", "weekendKey"), map: (r) => ({
      weekendKey: str(r.weekend_key), saturdayDate: str(r.saturday_date), sundayDate: str(r.sunday_date),
      payload: str(r.payload), updatedBy: str(r.updated_by), updatedByName: str(r.updated_by_name),
      updatedAt: str(r.updated_at), version: num0(r.version),
    }) },
    { name: "weekend_sync_requests", table: T("weekend_sync_requests"), target: C("weekend_sync_requests", "id"), map: (r) => ({
      id: str(r.id), kind: str(r.kind), status: str(r.status) ?? "pending",
      payload: str(r.payload) ?? "{}", requestedBy: str(r.requested_by), createdAt: str(r.created_at),
      startedAt: str(r.started_at), finishedAt: str(r.finished_at), result: str(r.result),
    }) },
    { name: "weekend_board_state", table: T("weekend_board_state"), target: C("weekend_board_state", "id"), map: (r) => ({
      id: str(r.id), payload: str(r.payload), revision: num0(r.revision),
      updatedAt: str(r.updated_at), weekendKey: str(r.weekend_key), cleanedWeekendKey: str(r.cleaned_weekend_key),
    }) },
    // Mirror of weekend_sync_requests for the Apps Script ingest sidecar (079):
    // global FIFO by created_at + attempts budget, copied so pending/running
    // jobs and their audit trail survive the cutover.
    { name: "ingest_jobs", table: T("ingest_jobs"), target: C("ingest_jobs", "id"), map: (r) => ({
      id: str(r.id), planilla: str(r.planilla), payload: str(r.payload) ?? "{}",
      status: str(r.status) ?? "pending", attempts: num0(r.attempts), createdAt: str(r.created_at),
      startedAt: str(r.started_at), finishedAt: str(r.finished_at), result: str(r.result),
    }) },
    { name: "slack_person_links", table: T("slack_person_links"), target: C("slack_person_links", "slackUserId"), map: (r) => ({
      slackUserId: str(r.slack_user_id), personId: str(r.person_id), createdBy: str(r.created_by),
      createdAt: str(r.created_at),
    }) },
    { name: "daily_guardia_fun_facts", table: T("daily_guardia_fun_facts"), target: C("daily_guardia_fun_facts", "id"), map: (r) => ({
      id: str(r.id), factText: str(r.fact_text), factHash: str(r.fact_hash),
      lang: str(r.lang) ?? "es", source: str(r.source), firstSeenAt: str(r.first_seen_at),
      lastUsedAt: str(r.last_used_at), useCount: num0(r.use_count),
    }) },
    { name: "daily_guardia_posts", table: T("daily_guardia_posts"), target: C("daily_guardia_posts", "calendarDate"), map: (r) => ({
      calendarDate: str(r.calendar_date), businessDayIndex: num0(r.business_day_index),
      supersGroupKey: str(r.supers_group_key) ?? "", supersLabel: str(r.supers_label) ?? "",
      ignawebGroupKey: str(r.ignaweb_group_key) ?? "", ignawebLabel: str(r.ignaweb_label) ?? "",
      funFactId: str(r.fun_fact_id), slackChannelId: str(r.slack_channel_id) ?? "",
      slackTs: str(r.slack_ts), status: str(r.status) ?? "pending", error: str(r.error),
      renderedText: str(r.rendered_text), requestedBy: str(r.requested_by) ?? "worker",
      createdAt: str(r.created_at), postedAt: str(r.posted_at),
      // 107: lease del claim (reclamo, no reserva). Sin este mapeo la lease
      // viajaría NULL a Supabase y una caída no sería recuperable del otro lado.
      postingAt: str(r.posting_at),
      funFactAttempted: num0(r.fun_fact_attempted),
    }) },
    // Accumulated excess per (scope, task, date, period) (082), read by
    // initiative-times.ts; the natural key (idx_gap_excess_buckets_key) is the
    // conflict target. `cap_seconds` is persisted so a future cap change never
    // reinterprets history.
    { name: "gap_excess_buckets", table: T("gap_excess_buckets"), target: C("gap_excess_buckets", "taskId", "scopeKey", "bucketDate", "period"), map: (r) => ({
      id: str(r.id), scopeKey: str(r.scope_key), taskId: str(r.task_id),
      bucketDate: str(r.bucket_date), period: str(r.period),
      excessSeconds: num0(r.excess_seconds), capSeconds: num0(r.cap_seconds, 3600),
      computedAt: str(r.computed_at),
    }) },
    { name: "gap_justifications", table: T("gap_justifications"), target: C("gap_justifications", "id"), map: (r) => ({
      id: str(r.id), taskId: str(r.task_id), memberId: str(r.member_id) ?? "",
      personId: str(r.person_id), gapDate: str(r.gap_date), windowFrom: str(r.window_from),
      windowTo: str(r.window_to), minutes: num0(r.minutes), motive: str(r.motive),
      link: str(r.link), authorUserId: str(r.author_user_id), status: str(r.status) ?? "active",
      // 083: anchor_kind is NOT NULL DEFAULT 'window' (bache rows); excess_date/
      // excess_period are NULL on 'window' rows and MUST stay NULL, otherwise a
      // justified-excess anchor would be read as a bache window.
      anchorKind: str(r.anchor_kind) ?? "window",
      excessDate: str(r.excess_date), excessPeriod: str(r.excess_period),
      createdAt: str(r.created_at), voidedAt: str(r.voided_at),
    }) },
    // External credentials (094) and POST /api/feedback idempotency (094).
    // Both persist durable rows (revocation audit / replay dedupe), so they
    // travel with the rest even though neither has an FK to enforce order.
    { name: "api_tokens", table: T("api_tokens"), target: C("api_tokens", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), tokenHash: str(r.token_hash), label: str(r.label),
      createdAt: str(r.created_at), revokedAt: str(r.revoked_at),
    }) },
    { name: "api_feedback_requests", table: T("api_feedback_requests"), target: C("api_feedback_requests", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), idempotencyKey: str(r.idempotency_key),
      recordId: str(r.record_id), createdAt: str(r.created_at),
    }) },
    // 109-118: attendance justifications, reprimands, manual task loads and
    // the wordle calendar. All of them carry real user data, so they travel.
    { name: "attendance_justifications", table: T("attendance_justifications"), target: C("attendance_justifications", "id"), map: (r) => ({
      id: str(r.id), userId: str(r.user_id), memberId: str(r.member_id), date: str(r.date),
      kind: str(r.kind) ?? "absence", justificationType: str(r.justification_type), motive: str(r.motive),
      authorUserId: str(r.author_user_id), status: str(r.status) ?? "active",
      createdAt: str(r.created_at), voidedAt: str(r.voided_at),
    }) },
    { name: "reprimands", table: T("reprimands"), target: C("reprimands", "id"), map: (r) => ({
      id: str(r.id), personId: str(r.person_id), date: str(r.date), note: str(r.note),
      createdBy: str(r.created_by), createdAt: str(r.created_at),
      updatedAt: str(r.updated_at), deletedAt: str(r.deleted_at), deletedBy: str(r.deleted_by),
    }) },
    { name: "manual_load_profiles", table: T("manual_load_profiles"), target: C("manual_load_profiles", "id"), map: (r) => ({
      id: str(r.id), personId: str(r.person_id), teamOwner: str(r.team_owner), bu: str(r.bu),
      track: str(r.track), activity: str(r.activity), enabled: num0(r.enabled, 1),
      createdAt: str(r.created_at),
    }) },
    { name: "manual_task_loads", table: T("manual_task_loads"), target: C("manual_task_loads", "id"), map: (r) => ({
      id: str(r.id), personId: str(r.person_id), clientEventId: str(r.client_event_id),
      workDate: str(r.work_date), teamOwner: str(r.team_owner), bu: str(r.bu), track: str(r.track),
      activity: str(r.activity), quantity: num0(r.quantity),
      found: num(r.found), notFound: num(r.not_found), hardMatch: num(r.hard_match),
      softMatch: num(r.soft_match), noMatch: num(r.no_match),
      createdAt: str(r.created_at), updatedAt: str(r.updated_at),
      syncStatus: str(r.sync_status) ?? "pending", syncStartedAt: str(r.sync_started_at),
      syncAttempts: num0(r.sync_attempts), sheetRow: num(r.sheet_row), lastError: str(r.last_error),
      syncedAt: str(r.synced_at),
    }) },
    { name: "daily_words", table: T("daily_words"), target: C("daily_words", "playDate"), map: (r) => ({
      playDate: str(r.play_date), word: str(r.word), hint: str(r.hint),
    }) },
    { name: "attempts", table: T("attempts"), target: C("attempts", "email", "playDate"), map: (r) => ({
      email: str(r.email), playDate: str(r.play_date), guessesJson: str(r.guesses_json),
      attemptsUsed: num(r.attempts_used), won: num(r.won), score: num(r.score),
      hintUsed: num0(r.hint_used), createdAt: str(r.created_at),
    }) },
    { name: "hints", table: T("hints"), target: C("hints", "email", "playDate"), map: (r) => ({
      email: str(r.email), playDate: str(r.play_date), createdAt: str(r.created_at),
    }) },
    { name: "plays", table: T("plays"), target: C("plays", "email", "playDate"), map: (r) => ({
      email: str(r.email), playDate: str(r.play_date), guessesJson: str(r.guesses_json),
      updatedAt: str(r.updated_at),
    }) },
    { name: "players", table: T("players"), target: C("players", "email"), map: (r) => ({
      email: str(r.email), createdAt: str(r.created_at),
    }) },
    { name: "league_meta", table: T("league_meta"), target: C("league_meta", "key"), map: (r) => ({
      key: str(r.key), value: str(r.value),
    }) },
    { name: "peopleforce_leave_cancellations", table: T("peopleforce_leave_cancellations"), target: C("peopleforce_leave_cancellations", "pfId"), map: (r) => ({
      pfId: str(r.pf_id), cancelledBy: str(r.cancelled_by), cancelledAt: str(r.cancelled_at),
      reason: str(r.reason),
    }) },
    { name: "schema_migrations", table: T("schema_migrations"), target: C("schema_migrations", "version"), map: (r) => ({
      version: str(r.version), appliedAt: str(r.applied_at),
    }) },
    { name: "seed_runs", table: T("seed_runs"), target: C("seed_runs", "name"), map: (r) => ({
      name: str(r.name), appliedAt: str(r.applied_at),
    }) },
  ];

  // Tables of drizzle-schema.ts deliberately NOT copied:
  //   - task_recompute_queue (092): an EPHEMERAL dirty (task, date) work queue
  //     the sheets push enqueues and a worker drains. Its rows are a "please
  //     recompute" signal tied to the OLD instance's pending work, not data:
  //     the new instance regenerates them on its own pushes, and copying stale
  //     entries would only trigger redundant recomputes.
  //   - initiative_delivery_daily_meta (078): BOOKKEEPING of the engine's
  //     boot backfill (077/084/106 completion markers, key/value). It is read
  //     only by the libsql backfills in lib/db/connection.ts; getDrizzleDb()
  //     builds the Postgres client/ORM without any backfill, so on Supabase the
  //     markers are inert. The aggregate rows they guard ARE copied above.
  //   - events (112): the wordle audit table. Nothing writes it on either
  //     engine (no INSERT exists in lib/wordle), and its PK is a GENERATED
  //     ALWAYS identity, so it cannot round-trip an explicit id without
  //     OVERRIDING SYSTEM VALUE. An empty table has nothing to copy.

  const known = new Set(specs.map((s) => s.name));
  for (const name of [...only, ...skip]) {
    if (!known.has(name)) {
      console.error(`BLOCKED — tabla desconocida en --only/--skip: "${name}"`);
      process.exitCode = 2;
      return;
    }
  }

  const selected = specs.filter(
    (s) => (only.size === 0 || only.has(s.name)) && !skip.has(s.name),
  );
  console.log(`TABLES TO COPY: ${selected.length}/${specs.length}${dryRun ? " (DRY RUN — no writes)" : ""}`);

  // Pre-flight: every sqlite table must have a PK or unique index, otherwise
  // re-runs could duplicate. (All 82 have PK — this asserts it on the snapshot.)
  const withoutUnique: string[] = [];
  for (const spec of selected) {
    const info = await lite.execute(`PRAGMA table_info("${spec.name}")`);
    const hasPk = (info.rows as unknown as Array<{ pk: number }>).some((c) => c.pk > 0);
    const idx = await lite.execute(`PRAGMA index_list("${spec.name}")`);
    const hasUnique = (idx.rows as unknown as Array<{ unique: number }>).some((r) => r.unique === 1);
    if (!hasPk && !hasUnique) withoutUnique.push(spec.name);
  }
  if (withoutUnique.length > 0) {
    console.log(`TABLES WITHOUT UNIQUE (re-run would duplicate): ${withoutUnique.join(", ")}`);
  } else {
    console.log("UNIQUE CHECK — every table has PK/unique: re-runs are safe no-ops.");
  }

  const db = getDrizzleDb();
  let failed = 0;
  const parity: Array<{ table: string; sqlite: number; before: number; after: number; ok: boolean }> = [];

  for (const spec of selected) {
    try {
      const liteRows = await lite.execute(`SELECT * FROM "${spec.name}"`);
      const sqliteCount = liteRows.rows.length;
      const before = await pgCount(db, spec.table);
      if (!dryRun && sqliteCount > 0) {
        // Bulk load: one TRANSACTION per table (one WAL flush per table instead
        // of one per chunk), bigger chunks, and `synchronous_commit=off` for the
        // duration of that transaction. A failure rolls the whole table back,
        // so a partially copied table is impossible.
        const CHUNK = 1000;
        const mapped = (liteRows.rows as unknown as Row[]).map(spec.map);
        await db.transaction(async (tx) => {
          await tx.execute(sql`set local synchronous_commit = off`);
          for (let i = 0; i < mapped.length; i += CHUNK) {
            await tx
              .insert(spec.table as never)
              .values(mapped.slice(i, i + CHUNK) as never)
              .onConflictDoNothing({ target: spec.target as never });
          }
        });
      }
      const after = dryRun ? before : await pgCount(db, spec.table);
      // Clean first run: after == before + sqlite. Idempotent re-run:
      // after == before (>= sqlite when the data is already there). A run that
      // resumes after an aborted attempt lands on after == sqlite exactly.
      const ok = dryRun
        ? true
        : after === before + sqliteCount ||
          (after === before && before >= sqliteCount) ||
          after === sqliteCount;
      parity.push({ table: spec.name, sqlite: sqliteCount, before, after, ok });
      console.log(
        `${ok ? "PASS" : "FAIL"} — ${spec.name}: sqlite=${sqliteCount} pg_before=${before} pg_after=${after}`,
      );
      if (!ok) failed += 1;
    } catch (error) {
      failed += 1;
      // The driver error message is only "Failed query: <sql>"; the real reason
      // (type overflow, missing column, constraint) is on `cause`. Print it so a
      // failed cutover is diagnosable without re-running under a debugger.
      const cause = (error as { cause?: unknown }).cause;
      const causeText =
        cause instanceof Error ? cause.message : cause === undefined ? "" : String(cause);
      console.log(
        `FAIL - ${spec.name}: ${error instanceof Error ? error.message : error}` +
          (causeText ? ` | cause: ${causeText.slice(0, 500)}` : ""),
      );
    }
  }

  // Las columnas de bache viven ahora en `initiative_delivery_daily`, pero la
  // tabla diaria de libsql no las tiene: se recalculan desde la proyección
  // (que SÍ se copió) después de la carga, para que el target quede igual que
  // los `initiative_daily_gap_stats` del origen. Si no copiaste la proyección,
  // no hay nada que recalcular.
  if (!dryRun && selected.some((spec) => spec.name === "initiative_delivery_projection")) {
    try {
      const dateRows = (await db.execute(sql`
        select distinct art_date
          from ${sql.raw(`"${TRACKER_SCHEMA}"."initiative_delivery_projection"`)}
         order by art_date
      `)) as unknown as Array<{ art_date: string }>;
      const result = await recomputeInitiativeGapStatsForDatesDrizzle(
        dateRows.map((row) => row.art_date),
      );
      console.log(
        `GAP STATS — ${result.rows} filas recalculadas en ${result.dates} día(s) desde la proyección`,
      );
    } catch (error) {
      console.log(
        `GAP STATS FAIL — ${error instanceof Error ? error.message : error}`,
      );
    }
  } else if (!dryRun && selected.some((spec) => spec.name === "initiative_delivery_daily")) {
    // Modo liviano: NO se copió la proyección. Los baches se toman de la tabla
    // chica del origen (`initiative_daily_gap_stats`, ~4.8k filas) y se
    // escriben en la misma fila diaria del target. El histórico de números
    // queda idéntico; el detalle de timeline viejo no se copia.
    try {
      const gapRows = (await lite.execute(`
        select art_date, schema_id, rpc_username, bache_seconds, bache_count, computed_at
          from initiative_daily_gap_stats
      `)).rows as unknown as Array<{
        art_date: string;
        schema_id: string;
        rpc_username: string;
        bache_seconds: number;
        bache_count: number;
        computed_at: string;
      }>;
      const CHUNK = 500;
      let updated = 0;
      for (let i = 0; i < gapRows.length; i += CHUNK) {
        const chunk = gapRows.slice(i, i + CHUNK);
        const values = sql.join(
          chunk.map(
            (row) =>
              sql`(${row.art_date}, ${row.schema_id}, ${row.rpc_username}, ${Number(row.bache_seconds)}, ${Number(row.bache_count)}, ${row.computed_at})`,
          ),
          sql`, `,
        );
        await db.execute(sql`
          update ${sql.raw(`"${TRACKER_SCHEMA}"."initiative_delivery_daily"`)} as d
             set bache_seconds = v.bache_seconds::double precision,
                 bache_count = v.bache_count::integer,
                 computed_at = v.computed_at::timestamptz
            from (values ${values}) as v(art_date, schema_id, rpc_username, bache_seconds, bache_count, computed_at)
           where d.art_date = v.art_date::date
             and d.schema_id = v.schema_id
             and d.rpc_username = v.rpc_username
        `);
        updated += chunk.length;
      }
      console.log(
        `GAP STATS — ${updated} filas de bache desde initiative_daily_gap_stats (sin proyección)`,
      );
    } catch (error) {
      console.log(
        `GAP STATS (gap stats) FAIL — ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  // Refresh planner statistics for every copied table. Without this, Postgres
  // plans against empty-table stats right after a bulk load, which is exactly
  // when the worst plans get chosen on the big tables.
  if (!dryRun && selected.length > 0) {
    let analyzed = 0;
    for (const spec of selected) {
      try {
        await db.execute(sql`analyze ${spec.table as never}`);
        analyzed += 1;
      } catch (error) {
        console.log(
          `ANALYZE FAIL - ${spec.name}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    console.log(`ANALYZE — ${analyzed}/${selected.length} tablas con estadísticas nuevas`);
  }

  // Truncated-FK verification: the auto-generated FK name from
  // vacation_supervisor_blocks to vacation_supervisor_requests exceeds 63
  // chars, so Postgres truncates it — confirm the constraint exists under
  // its real (truncated) name, and prove it enforces (orphan insert fails).
  try {
    const cons = await db.execute(sql`
      SELECT conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conrelid::regclass::text IN ('vacation_supervisor_blocks', 'vacation_blocks')
        AND contype = 'f'`);
    for (const c of cons as unknown as Array<{ conname: string; def: string }>) {
      console.log(`FK — ${c.conname} (len=${c.conname.length}): ${c.def}`);
    }
    let enforced = false;
    try {
      await db.execute(sql`
        INSERT INTO vacation_supervisor_blocks (request_id, start_date, end_date)
        VALUES ('fk-probe-orphan-2099', '2099-01-01', '2099-01-07')`);
      // No FK (unexpected): remove the probe row so no residue stays behind.
      await db.execute(sql`
        DELETE FROM vacation_supervisor_blocks WHERE request_id = 'fk-probe-orphan-2099'`);
    } catch {
      enforced = true;
    }
    console.log(`${enforced ? "PASS" : "FAIL"} — truncated FK enforces (orphan block rejected)`);
    if (!enforced) failed += 1;
  } catch (error) {
    failed += 1;
    console.log(`FAIL — FK check: ${error instanceof Error ? error.message : error}`);
  }

  const mismatched = parity.filter((p) => !p.ok);
  console.log(
    `MIGRATE-DATA RESULT: ${failed === 0 ? "PASS" : "FAIL"} — tables=${parity.length} failed=${failed}` +
      (mismatched.length > 0 ? ` mismatched=[${mismatched.map((m) => m.table).join(", ")}]` : "") +
      (withoutUnique.length > 0 ? ` no_unique=[${withoutUnique.join(", ")}]` : " no_unique=[]"),
  );
  lite.close();
  await closeDrizzle();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("MIGRATE-DATA RESULT: FAIL —", error instanceof Error ? error.message : error);
  process.exit(1);
});
