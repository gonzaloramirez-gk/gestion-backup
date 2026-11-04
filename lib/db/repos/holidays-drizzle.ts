/**
 * Holidays repository — Drizzle (Supabase Postgres) parallels.
 *
 * One-to-one mirror of lib/db/repos/holidays.ts for the migration spike:
 * same domain types, same semantics (upsert by date, INSERT OR IGNORE via
 * onConflictDoNothing, range reads ordered by date). The libsql functions
 * stay the live path — nothing here is called by production code yet.
 */
import { and, asc, eq, gte, lte, notInArray } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { holidayRemovals, holidays, holidaysCacheMeta } from "../drizzle-schema";
import type { Holiday } from "@/lib/domain";
import { todayISO } from "@/lib/domain/date";

// Drizzle infers text columns as string (no CHECK-level enum), so source
// is narrowed to the domain union here — the DB CHECK enforces the values.
function toHoliday(row: { date: string; name: string; type: string; source: string }): Holiday {
  return {
    date: row.date,
    name: row.name,
    type: row.type,
    source: row.source as Holiday["source"],
  };
}

/** Upsert batch: each date keeps the most recent name/type/source. */
export async function upsertHolidaysDrizzle(holidaysList: Holiday[]): Promise<void> {
  if (holidaysList.length === 0) return;
  const db = getDrizzleDb();
  for (const holiday of holidaysList) {
    await db
      .insert(holidays)
      .values(holiday)
      .onConflictDoUpdate({
        target: holidays.date,
        set: { name: holiday.name, type: holiday.type, source: holiday.source },
      });
  }
}

/** Holidays inside an inclusive date range (ordered by date). */
export async function getHolidaysByRangeDrizzle(from: string, to: string): Promise<Holiday[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(holidays)
    .where(and(gte(holidays.date, from), lte(holidays.date, to)))
    .orderBy(asc(holidays.date));
  return rows.map(toHoliday);
}

/** ALL cached holidays (to build the rules-engine Set). */
export async function getAllHolidaysDrizzle(): Promise<Holiday[]> {
  const db = getDrizzleDb();
  const rows = await db.select().from(holidays).orderBy(asc(holidays.date));
  return rows.map(toHoliday);
}

/** Cache-meta value for a key (e.g. last_fetch), or undefined. */
export async function getHolidayMetaDrizzle(key: string): Promise<string | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ value: holidaysCacheMeta.value })
    .from(holidaysCacheMeta)
    .where(eq(holidaysCacheMeta.key, key));
  return rows[0]?.value;
}

export async function setHolidayMetaDrizzle(key: string, value: string): Promise<void> {
  const db = getDrizzleDb();
  await db
    .insert(holidaysCacheMeta)
    .values({ key, value })
    .onConflictDoUpdate({ target: holidaysCacheMeta.key, set: { value } });
}

/** Deletes a holiday row (PM cancellation). */
export async function removeHolidayDrizzle(date: string): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(holidays).where(eq(holidays.date, date));
}

/** Records the date as cancelled: the daily sync will not re-insert it. */
export async function addHolidayRemovalDrizzle(date: string): Promise<void> {
  const db = getDrizzleDb();
  await db
    .insert(holidayRemovals)
    .values({ date, removedAt: todayISO() })
    .onConflictDoNothing({ target: holidayRemovals.date });
}

/** Lifts the cancellation (when manually creating/editing that date). */
export async function clearHolidayRemovalDrizzle(date: string): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(holidayRemovals).where(eq(holidayRemovals.date, date));
}

/** PM-cancelled dates (holiday_removals). */
export async function listHolidayRemovalsDrizzle(): Promise<string[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ date: holidayRemovals.date })
    .from(holidayRemovals)
    .orderBy(asc(holidayRemovals.date));
  return rows.map((row) => row.date);
}

/** Dates with a manual holiday (source 'manual') — the sync never overwrites. */
export async function listManualHolidayDatesDrizzle(): Promise<string[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ date: holidays.date })
    .from(holidays)
    .where(eq(holidays.source, "manual"));
  return rows.map((row) => row.date);
}

/**
 * Borra del cache los feriados `override` que ya no están en el set actual.
 * Los overrides viven en el código: si uno se retira (calendario oficial
 * corregido), el upsert no lo saca nunca y el día quedaría marcado como
 * feriado para siempre. `manual` y `api` no se tocan.
 */
export async function deleteOverridesNotInDrizzle(dates: string[]): Promise<void> {
  const db = getDrizzleDb();
  if (dates.length === 0) {
    await db.delete(holidays).where(eq(holidays.source, "override"));
    return;
  }
  await db
    .delete(holidays)
    .where(and(eq(holidays.source, "override"), notInArray(holidays.date, dates)));
}
