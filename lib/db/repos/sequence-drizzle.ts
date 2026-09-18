/**
 * Sequence repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/sequence.ts: allocates a per-table
 * insertion sequence for deterministic same-day ordering. The libsql
 * function stays the live path — nothing here is called by production
 * code yet (see lib/db/driver.ts).
 */
import { max } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { trackingRecords } from "../drizzle-schema";

type SequenceTable = "tracking_records";

/** Allocate a per-table insertion sequence for deterministic same-day ordering. */
export async function nextSequenceDrizzle(table: SequenceTable): Promise<number> {
  const db = getDrizzleDb();
  if (table !== "tracking_records") throw new Error(`Unknown sequence table: ${table}`);
  const rows = await db.select({ value: max(trackingRecords.createdSequence) }).from(trackingRecords);
  return Number(rows[0]?.value ?? 0) + 1;
}
