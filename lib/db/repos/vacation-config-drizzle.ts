/**
 * Vacation user config repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/vacation-config.ts: seniority + max
 * blocks per member, migration defaults when the row is missing. The libsql
 * functions stay the live path — nothing here is called by production code
 * yet (see lib/db/driver.ts).
 */
import { eq } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { vacationUserConfig } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { VacationUserConfig } from "./vacation-config";

export { VACATION_CONFIG_DEFAULTS, type VacationUserConfig } from "./vacation-config";
import { VACATION_CONFIG_DEFAULTS } from "./vacation-config";

function toConfig(row: typeof vacationUserConfig.$inferSelect): VacationUserConfig {
  return normalizeRowTimestamps({
    memberId: row.memberId,
    seniorityYears: row.seniorityYears,
    maxBlocks: row.maxBlocks,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  });
}

export async function getVacationUserConfigDrizzle(memberId: string): Promise<VacationUserConfig> {
  const db = getDrizzleDb();
  const rows = await db.select().from(vacationUserConfig).where(eq(vacationUserConfig.memberId, memberId));
  if (!rows[0]) {
    return {
      memberId,
      seniorityYears: VACATION_CONFIG_DEFAULTS.seniorityYears,
      maxBlocks: VACATION_CONFIG_DEFAULTS.maxBlocks,
      updatedBy: "",
      updatedAt: "",
    };
  }
  return toConfig(rows[0]);
}

export async function upsertVacationUserConfigDrizzle(
  memberId: string,
  input: { seniorityYears: number; maxBlocks: number; updatedBy: string },
): Promise<VacationUserConfig> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  await db
    .insert(vacationUserConfig)
    .values({
      memberId,
      seniorityYears: input.seniorityYears,
      maxBlocks: input.maxBlocks,
      updatedBy: input.updatedBy,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: vacationUserConfig.memberId,
      set: {
        seniorityYears: input.seniorityYears,
        maxBlocks: input.maxBlocks,
        updatedBy: input.updatedBy,
        updatedAt: now,
      },
    });
  const rows = await db.select().from(vacationUserConfig).where(eq(vacationUserConfig.memberId, memberId));
  if (!rows[0]) throw new Error(`Vacation config ${memberId} could not be read after upsert.`);
  return toConfig(rows[0]);
}
