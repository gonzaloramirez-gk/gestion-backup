/**
 * Carga manual de tareas no trackeadas — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/manual-loads.ts:
 *   1. Profiles: which initiatives each person may load. Having a row IS the
 *      section permission.
 *   2. Loads + Sheets outbox: the day's row and its sync state, in the SAME row.
 *
 * EQUIVALENCE NOTES (explicit dialect decisions):
 * - ORDERING. libsql sorts with `COLLATE NOCASE`; Postgres has no NOCASE, so the
 *   same ordering is expressed with `lower(col)` (the convention this repo
 *   already uses for NOCASE columns). The sets are tiny (profiles per person),
 *   so no functional index is needed.
 * - CLAIM. The libsql claim is SELECT + conditional UPDATE with `rowsAffected`
 *   as the ownership test. Here the candidate is read with
 *   `FOR UPDATE SKIP LOCKED` and the ownership UPDATE runs in the SAME
 *   transaction, so two workers can never claim the same row and a busy row is
 *   skipped instead of blocking (SQLite serialized writers; Postgres does not).
 * - AFFECTED ROWS. Conditional writes ask for `.returning()`; a non-empty
 *   result is libsql's `changes > 0`.
 * - TIMESTAMPS. `normalizeRowTimestamps` keeps the ISO shape the libsql client
 *   emits, so `updatedAt` round-trips into the `markLoadSynced` guard verbatim.
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, isNotNull, lt, notInArray, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { manualLoadProfiles, manualTaskLoads } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { ManualLoadActivity, ManualLoadValues } from "@/lib/domain/manual-loads";

export type ManualLoadProfile = {
  id: string;
  personId: string;
  teamOwner: string;
  bu: string;
  track: string;
  activity: ManualLoadActivity;
  enabled: boolean;
};

export type ManualLoadSyncStatus = "pending" | "syncing" | "sent" | "error";

export type ManualTaskLoad = {
  id: string;
  personId: string;
  clientEventId: string;
  workDate: string;
  teamOwner: string;
  bu: string;
  track: string;
  activity: ManualLoadActivity;
  quantity: number;
  found: number | null;
  notFound: number | null;
  hardMatch: number | null;
  softMatch: number | null;
  noMatch: number | null;
  createdAt: string;
  updatedAt: string;
  syncStatus: ManualLoadSyncStatus;
  syncStartedAt: string | null;
  syncAttempts: number;
  sheetRow: number | null;
  lastError: string | null;
  syncedAt: string | null;
};

/** Retries before the row is terminal (the drain runs every 30 s). */
export const MANUAL_LOAD_SYNC_MAX_ATTEMPTS = 5;

/** A `syncing` row older than this is a worker that died mid-push. */
export const MANUAL_LOAD_SYNC_STALE_MS = 5 * 60 * 1000;

type ProfileRow = typeof manualLoadProfiles.$inferSelect;
type LoadRow = typeof manualTaskLoads.$inferSelect;

function toProfile(row: ProfileRow): ManualLoadProfile {
  return {
    id: row.id,
    personId: row.personId,
    teamOwner: row.teamOwner,
    bu: row.bu,
    track: row.track,
    activity: row.activity as ManualLoadActivity,
    enabled: Number(row.enabled) === 1,
  };
}

function toLoad(row: LoadRow): ManualTaskLoad {
  const normalized = normalizeRowTimestamps({
    id: row.id,
    personId: row.personId,
    clientEventId: row.clientEventId,
    workDate: row.workDate,
    teamOwner: row.teamOwner,
    bu: row.bu,
    track: row.track,
    activity: row.activity,
    quantity: Number(row.quantity),
    found: row.found === null ? null : Number(row.found),
    notFound: row.notFound === null ? null : Number(row.notFound),
    hardMatch: row.hardMatch === null ? null : Number(row.hardMatch),
    softMatch: row.softMatch === null ? null : Number(row.softMatch),
    noMatch: row.noMatch === null ? null : Number(row.noMatch),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    syncStatus: row.syncStatus,
    syncStartedAt: row.syncStartedAt,
    syncAttempts: Number(row.syncAttempts ?? 0),
    sheetRow: row.sheetRow === null ? null : Number(row.sheetRow),
    lastError: row.lastError,
    syncedAt: row.syncedAt,
  });
  return normalized as ManualTaskLoad;
}

/** The six numeric fields in the shape the sheet builder consumes. */
// `valuesOf` is pure and lives in the libsql module (the source of truth); the
// facade re-exports it from there, so there is exactly one implementation.

// ---------------------------------------------------------------------------
// Perfiles (permiso + config)
// ---------------------------------------------------------------------------

/** Enabled initiatives of one person (sidebar + form come from here). */
export async function listActiveProfilesDrizzle(personId: string): Promise<ManualLoadProfile[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(manualLoadProfiles)
    .where(and(eq(manualLoadProfiles.personId, personId), eq(manualLoadProfiles.enabled, 1)))
    .orderBy(
      sql`lower(${manualLoadProfiles.teamOwner})`,
      sql`lower(${manualLoadProfiles.bu})`,
      sql`lower(${manualLoadProfiles.track})`,
      asc(manualLoadProfiles.activity),
    );
  return rows.map(toProfile);
}

/** ALL profiles (including disabled) — seed report, not UI. */
export async function listProfilesDrizzle(personId: string): Promise<ManualLoadProfile[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(manualLoadProfiles)
    .where(eq(manualLoadProfiles.personId, personId))
    .orderBy(
      sql`lower(${manualLoadProfiles.bu})`,
      sql`lower(${manualLoadProfiles.track})`,
      asc(manualLoadProfiles.activity),
    );
  return rows.map(toProfile);
}

/** Can they see the section? One indexed probe (EXISTS, not COUNT). */
export async function hasActiveProfileDrizzle(personId: string): Promise<boolean> {
  const rows = await getDrizzleDb()
    .select({ ok: sql<number>`1` })
    .from(manualLoadProfiles)
    .where(and(eq(manualLoadProfiles.personId, personId), eq(manualLoadProfiles.enabled, 1)))
    .limit(1);
  return rows.length > 0;
}

/**
 * The EXACT profile the user says they are loading. The server action requires
 * it: without this a modified client could load an initiative it does not own
 * (or invent a bu/team_owner).
 */
export async function findActiveProfileDrizzle(
  personId: string,
  bu: string,
  track: string,
  activity: string,
): Promise<ManualLoadProfile | undefined> {
  const rows = await getDrizzleDb()
    .select()
    .from(manualLoadProfiles)
    .where(
      and(
        eq(manualLoadProfiles.personId, personId),
        eq(manualLoadProfiles.bu, bu),
        eq(manualLoadProfiles.track, track),
        eq(manualLoadProfiles.activity, activity),
        eq(manualLoadProfiles.enabled, 1),
      ),
    )
    .limit(1);
  return rows[0] ? toProfile(rows[0]) : undefined;
}

/**
 * Idempotent profile upsert. Used by the seed: `team_owner` is config and is
 * overwritten, and so is `enabled` — turning an initiative off is re-running the
 * seed with `enabled: false`.
 */
export async function upsertProfileDrizzle(input: {
  personId: string;
  teamOwner: string;
  bu: string;
  track: string;
  activity: string;
  enabled?: boolean;
}): Promise<void> {
  const enabled = input.enabled === false ? 0 : 1;
  await getDrizzleDb()
    .insert(manualLoadProfiles)
    .values({
      id: randomUUID(),
      personId: input.personId,
      teamOwner: input.teamOwner,
      bu: input.bu,
      track: input.track,
      activity: input.activity,
      enabled,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: [
        manualLoadProfiles.personId,
        manualLoadProfiles.bu,
        manualLoadProfiles.track,
        manualLoadProfiles.activity,
      ],
      set: { teamOwner: input.teamOwner, enabled },
    });
}

// ---------------------------------------------------------------------------
// Cargas del día
// ---------------------------------------------------------------------------

/** Loads of one person for one ART day (one per initiative). */
export async function listLoadsForDayDrizzle(personId: string, workDate: string): Promise<ManualTaskLoad[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(manualTaskLoads)
    .where(and(eq(manualTaskLoads.personId, personId), eq(manualTaskLoads.workDate, workDate)))
    .orderBy(asc(manualTaskLoads.createdAt));
  return rows.map(toLoad);
}

export async function getLoadByIdDrizzle(id: string): Promise<ManualTaskLoad | undefined> {
  const rows = await getDrizzleDb().select().from(manualTaskLoads).where(eq(manualTaskLoads.id, id));
  return rows[0] ? toLoad(rows[0]) : undefined;
}

/**
 * Create or correct the day's row. The UNIQUE (person, date, bu, track, activity)
 * is the business rule: one row per initiative per day, and loading again
 * UPDATES it.
 *
 * The update never touches `client_event_id` (the sheet is relocated by that
 * UUID) nor `created_at` (a correction keeps the event's original timestamp).
 * `sync_attempts` resets ONLY from `error`: a human edit is a new reason to
 * retry, but a failing loop must not reset itself.
 */
export async function upsertLoadDrizzle(input: {
  personId: string;
  workDate: string;
  teamOwner: string;
  bu: string;
  track: string;
  activity: ManualLoadActivity;
  values: ManualLoadValues;
}): Promise<ManualTaskLoad> {
  const now = new Date().toISOString();
  const db = getDrizzleDb();
  await db
    .insert(manualTaskLoads)
    .values({
      id: randomUUID(),
      personId: input.personId,
      clientEventId: randomUUID(),
      workDate: input.workDate,
      teamOwner: input.teamOwner,
      bu: input.bu,
      track: input.track,
      activity: input.activity,
      quantity: input.values.quantity ?? 0,
      found: input.values.found,
      notFound: input.values.not_found,
      hardMatch: input.values.hard_match,
      softMatch: input.values.soft_match,
      noMatch: input.values.no_match,
      createdAt: now,
      updatedAt: now,
      syncStatus: "pending",
    })
    .onConflictDoUpdate({
      target: [
        manualTaskLoads.personId,
        manualTaskLoads.workDate,
        manualTaskLoads.bu,
        manualTaskLoads.track,
        manualTaskLoads.activity,
      ],
      set: {
        teamOwner: input.teamOwner,
        quantity: input.values.quantity ?? 0,
        found: input.values.found,
        notFound: input.values.not_found,
        hardMatch: input.values.hard_match,
        softMatch: input.values.soft_match,
        noMatch: input.values.no_match,
        updatedAt: now,
        syncStatus: "pending",
        syncStartedAt: null,
        lastError: null,
        syncAttempts: sql`CASE WHEN ${manualTaskLoads.syncStatus} = 'error' THEN 0 ELSE ${manualTaskLoads.syncAttempts} END`,
      },
    });

  const rows = await db
    .select()
    .from(manualTaskLoads)
    .where(
      and(
        eq(manualTaskLoads.personId, input.personId),
        eq(manualTaskLoads.workDate, input.workDate),
        eq(manualTaskLoads.bu, input.bu),
        eq(manualTaskLoads.track, input.track),
        eq(manualTaskLoads.activity, input.activity),
      ),
    );
  const row = rows[0];
  if (!row) throw new Error("No se pudo leer la carga recién guardada.");
  return toLoad(row);
}

// ---------------------------------------------------------------------------
// Outbox (worker drain + immediate push)
// ---------------------------------------------------------------------------

/**
 * Claim of ONE load (immediate push from the server action).
 *
 * Same atomic primitive as the drain: the conditional UPDATE decides ownership.
 * If the worker already took it, returns undefined and nothing is pushed twice.
 */
export async function claimLoadForSyncDrizzle(id: string): Promise<ManualTaskLoad | undefined> {
  const now = new Date().toISOString();
  const claimed = await getDrizzleDb()
    .update(manualTaskLoads)
    .set({
      syncStatus: "syncing",
      syncStartedAt: now,
      syncAttempts: sql`${manualTaskLoads.syncAttempts} + 1`,
    })
    .where(and(eq(manualTaskLoads.id, id), eq(manualTaskLoads.syncStatus, "pending")))
    .returning();
  return claimed[0] ? toLoad(claimed[0]) : undefined;
}

/**
 * Oldest pending row, in edit order (a correction is pushed before an older
 * load).
 *
 * `excludedIds` mirrors `claimNextIngestJobExcluding`: the drain passes the rows
 * it already attempted this pass. Without it, a row that fails goes back to
 * `pending` immediately and the loop re-claims it in the same tick, burning the
 * five retries in one second instead of spacing them 30 s apart.
 *
 * Candidate read and ownership UPDATE share ONE transaction; the candidate is
 * locked with `FOR UPDATE SKIP LOCKED` so a second drainer skips it instead of
 * blocking on it.
 */
export async function claimNextPendingSyncDrizzle(
  excludedIds: readonly string[] = [],
): Promise<ManualTaskLoad | undefined> {
  const excluded = [...new Set(excludedIds)].filter((id) => id.length > 0);
  const now = new Date().toISOString();
  const db = getDrizzleDb();
  return db.transaction(async (tx) => {
    const candidates = await tx
      .select({ id: manualTaskLoads.id })
      .from(manualTaskLoads)
      .where(
        and(
          eq(manualTaskLoads.syncStatus, "pending"),
          excluded.length > 0 ? notInArray(manualTaskLoads.id, excluded) : undefined,
        ),
      )
      .orderBy(asc(manualTaskLoads.updatedAt))
      .limit(1)
      .for("update", { skipLocked: true });
    const candidate = candidates[0];
    if (!candidate) return undefined;
    const claimed = await tx
      .update(manualTaskLoads)
      .set({
        syncStatus: "syncing",
        syncStartedAt: now,
        syncAttempts: sql`${manualTaskLoads.syncAttempts} + 1`,
      })
      .where(and(eq(manualTaskLoads.id, candidate.id), eq(manualTaskLoads.syncStatus, "pending")))
      .returning();
    return claimed[0] ? toLoad(claimed[0]) : undefined;
  });
}

/**
 * Push OK: stores the real sheet row (for a correction's update).
 *
 * The UPDATE is GUARDED by state + the claim's `updated_at`: if the user saved a
 * correction while the push was in flight, the row is no longer the same (the
 * upsert left it `pending` with a new timestamp) and it is NOT marked sent — the
 * old version is on the sheet and the drain pushes the new one. Without this
 * guard the correction was lost: DB with v2, sheet with v1, status sent.
 */
export async function markLoadSyncedDrizzle(
  id: string,
  sheetRow: number,
  expectedUpdatedAt: string,
): Promise<boolean> {
  const rows = await getDrizzleDb()
    .update(manualTaskLoads)
    .set({
      syncStatus: "sent",
      syncedAt: new Date().toISOString(),
      sheetRow,
      lastError: null,
      syncStartedAt: null,
    })
    .where(
      and(
        eq(manualTaskLoads.id, id),
        eq(manualTaskLoads.syncStatus, "syncing"),
        eq(manualTaskLoads.updatedAt, expectedUpdatedAt),
      ),
    )
    .returning({ id: manualTaskLoads.id });
  return rows.length > 0;
}

/**
 * Transient failure → back to pending until the budget is spent; afterwards it
 * stays `error` (terminal, visible in the ops counter, unblocked by a user edit).
 */
export async function markLoadSyncErrorDrizzle(id: string, message: string): Promise<void> {
  const load = await getLoadByIdDrizzle(id);
  if (!load) return;
  const trimmed = message.slice(0, 500);
  if (load.syncAttempts >= MANUAL_LOAD_SYNC_MAX_ATTEMPTS) {
    await getDrizzleDb()
      .update(manualTaskLoads)
      .set({
        syncStatus: "error",
        lastError: `reintentos agotados (${load.syncAttempts}): ${trimmed}`,
        syncStartedAt: null,
      })
      .where(eq(manualTaskLoads.id, id));
    return;
  }
  await getDrizzleDb()
    .update(manualTaskLoads)
    .set({ syncStatus: "pending", lastError: trimmed, syncStartedAt: null })
    .where(eq(manualTaskLoads.id, id));
}

/** Returns orphan `syncing` rows to pending (a worker died mid-push). */
export async function reclaimStaleSyncsDrizzle(nowMs: number = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - MANUAL_LOAD_SYNC_STALE_MS).toISOString();
  const rows = await getDrizzleDb()
    .update(manualTaskLoads)
    .set({ syncStatus: "pending", syncStartedAt: null })
    .where(
      and(
        eq(manualTaskLoads.syncStatus, "syncing"),
        isNotNull(manualTaskLoads.syncStartedAt),
        lt(manualTaskLoads.syncStartedAt, cutoff),
      ),
    )
    .returning({ id: manualTaskLoads.id });
  return rows.length;
}

/** Live queue size for the worker diagnostics (never throws). */
export async function countPendingSyncsDrizzle(): Promise<number> {
  try {
    const rows = await getDrizzleDb()
      .select({ n: sql<string>`count(*)` })
      .from(manualTaskLoads)
      .where(inArray(manualTaskLoads.syncStatus, ["pending", "syncing"]));
    return Number(rows[0]?.n ?? 0);
  } catch {
    return 0;
  }
}
