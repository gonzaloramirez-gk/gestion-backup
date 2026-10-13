/**
 * Captcha sync state repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/captcha-sync.ts (migration 098): one row per
 * ART day holding that day's session cookies, the last tick result and the
 * fetch/insert counters. Each writer upserts only its own columns, exactly like
 * the libsql original (`saveCaptchaSession` never clobbers the last tick and
 * vice versa). The libsql functions stay the live path — nothing here is called
 * by production code yet (see lib/db/driver.ts).
 *
 * The row is returned in the libsql snake_case shape (`art_date`,
 * `last_tick_at`, ...), with Postgres timestamptz strings normalized back to the
 * ISO form the Turso client emits.
 */
import { eq, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { captchaSyncState } from "../drizzle-schema";
import type { CaptchaSyncState } from "./captcha-sync";
import { normalizeRowTimestamps } from "./normalize-row";

type CaptchaSyncStateDbRow = typeof captchaSyncState.$inferSelect;

function toSyncState(row: CaptchaSyncStateDbRow): CaptchaSyncState {
  return normalizeRowTimestamps({
    art_date: row.artDate,
    session_cookie_0: row.sessionCookie0,
    session_cookie_1: row.sessionCookie1,
    updated_by: row.updatedBy,
    updated_at: row.updatedAt,
    last_tick_at: row.lastTickAt,
    last_status: row.lastStatus,
    last_fetched: Number(row.lastFetched),
    last_inserted: Number(row.lastInserted),
  });
}

export async function getCaptchaSyncStateDrizzle(artDate: string): Promise<CaptchaSyncState | null> {
  const rows = await getDrizzleDb().select().from(captchaSyncState).where(eq(captchaSyncState.artDate, artDate));
  return rows[0] ? toSyncState(rows[0]) : null;
}

/** Guarda los cookies del día (el primer guardado del día habilita el tick). */
export async function saveCaptchaSessionDrizzle(
  artDate: string,
  cookie0: string,
  cookie1: string,
  updatedBy: string | null,
): Promise<void> {
  const now = new Date().toISOString();
  await getDrizzleDb()
    .insert(captchaSyncState)
    .values({ artDate, sessionCookie0: cookie0, sessionCookie1: cookie1, updatedBy, updatedAt: now })
    .onConflictDoUpdate({
      target: captchaSyncState.artDate,
      set: {
        sessionCookie0: sql`excluded.session_cookie_0`,
        sessionCookie1: sql`excluded.session_cookie_1`,
        updatedBy: sql`excluded.updated_by`,
        updatedAt: sql`excluded.updated_at`,
      },
    });
}

/** Registra el resultado de un tick (fetch + upsert). */
export async function recordCaptchaTickDrizzle(
  artDate: string,
  status: string,
  fetched: number,
  inserted: number,
): Promise<void> {
  const now = new Date().toISOString();
  await getDrizzleDb()
    .insert(captchaSyncState)
    .values({ artDate, lastTickAt: now, lastStatus: status, lastFetched: fetched, lastInserted: inserted })
    .onConflictDoUpdate({
      target: captchaSyncState.artDate,
      set: {
        lastTickAt: sql`excluded.last_tick_at`,
        lastStatus: sql`excluded.last_status`,
        lastFetched: sql`excluded.last_fetched`,
        lastInserted: sql`excluded.last_inserted`,
      },
    });
}
