/**
 * Roll-up diario de captcha (Drizzle / Supabase Postgres). Espejo de
 * captcha-day-stats.ts (libsql), que es la fuente de verdad de comportamiento.
 */
import { and, asc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";

import type { CaptchaUserDayRollup } from "@/lib/domain/captcha";

import { getDrizzleDb } from "../drizzle";
import { captchaTasks, captchaUserDayStats } from "../drizzle-schema";

export type CaptchaDayStatsRow = CaptchaUserDayRollup;

type CaptchaDayStatsDbRow = typeof captchaUserDayStats.$inferSelect;

function parseReasonCounts(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const count = Number(value);
      if (Number.isFinite(count) && count > 0) out[key] = count;
    }
    return out;
  } catch {
    return {};
  }
}

function parseBuckets(raw: string | null): number[] {
  const out = new Array<number>(48).fill(0);
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return out;
    for (let i = 0; i < out.length; i += 1) {
      const value = Number(parsed[i] ?? 0);
      out[i] = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
    }
  } catch {
    // JSON corrupto: buckets vacíos, nunca romper la lectura.
  }
  return out;
}

function toRow(row: CaptchaDayStatsDbRow): CaptchaDayStatsRow {
  return {
    artDate: row.artDate,
    email: row.email,
    taken: Number(row.taken) || 0,
    completed: Number(row.completed) || 0,
    timedOut: Number(row.timedOut) || 0,
    banned: Number(row.banned) || 0,
    other: Number(row.other) || 0,
    reasonCounts: parseReasonCounts(row.reasonCounts),
    firstClaimedAt: row.firstClaimedAt ?? null,
    firstCompletedAt: row.firstCompletedAt ?? null,
    lastCompletedAt: row.lastCompletedAt ?? null,
    halfHourCompleted: parseBuckets(row.halfHourCompleted),
    halfHourAny: parseBuckets(row.halfHourAny),
  };
}

function insertValues(row: CaptchaUserDayRollup) {
  return {
    artDate: row.artDate,
    email: row.email,
    taken: row.taken,
    completed: row.completed,
    timedOut: row.timedOut,
    banned: row.banned,
    other: row.other,
    reasonCounts: JSON.stringify(row.reasonCounts),
    firstClaimedAt: row.firstClaimedAt,
    firstCompletedAt: row.firstCompletedAt,
    lastCompletedAt: row.lastCompletedAt,
    halfHourCompleted: JSON.stringify(row.halfHourCompleted),
    halfHourAny: JSON.stringify(row.halfHourAny),
    computedAt: new Date().toISOString(),
  };
}

/** Reemplaza el día entero en UNA transacción: un lector nunca ve el día a medias. */
export async function replaceCaptchaDayStatsDrizzle(
  artDate: string,
  rows: readonly CaptchaUserDayRollup[],
): Promise<void> {
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    await tx.delete(captchaUserDayStats).where(eq(captchaUserDayStats.artDate, artDate));
    if (rows.length === 0) return;
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(captchaUserDayStats).values(rows.slice(i, i + 500).map(insertValues));
    }
  });
}

/** Roll-ups del rango, opcionalmente acotados a un conjunto de emails. */
export async function listCaptchaDayStatsByRangeDrizzle(
  desde: string,
  hasta: string,
  emails?: readonly string[],
): Promise<CaptchaDayStatsRow[]> {
  const keys = emails
    ? [...new Set(emails.map((email) => email.trim().toLowerCase()).filter((key) => key.length > 0))]
    : [];
  if (emails && keys.length === 0) return [];
  const filters = [gte(captchaUserDayStats.artDate, desde), lte(captchaUserDayStats.artDate, hasta)];
  if (keys.length > 0) filters.push(inArray(captchaUserDayStats.email, keys));
  const rows = await getDrizzleDb()
    .select()
    .from(captchaUserDayStats)
    .where(and(...filters))
    .orderBy(asc(captchaUserDayStats.artDate), asc(captchaUserDayStats.email));
  return rows.map(toRow);
}

/**
 * Purga el crudo anterior a `cutoff` SOLO de los días que ya tienen roll-up.
 * `captcha_tasks.art_date` es TEXT a propósito (el path de escritura mete ''),
 * por eso el EXISTS castea a date contra la columna nueva.
 */
export async function pruneCaptchaTasksDrizzle(cutoff: string): Promise<number> {
  const db = getDrizzleDb();
  const [counted] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(captchaTasks)
    .where(
      and(
        lt(captchaTasks.artDate, cutoff),
        sql`exists (
          select 1 from ${captchaUserDayStats} s
          where s.art_date = ${captchaTasks.artDate}::date
        )`,
      ),
    );
  const total = Number(counted?.n ?? 0);
  if (total === 0) return 0;
  await db.execute(sql`
    delete from ${captchaTasks} c
    where c.art_date < ${cutoff}
      and exists (
        select 1 from ${captchaUserDayStats} s
        where s.art_date = c.art_date::date
      )
  `);
  return total;
}

/** Días del rango que ya tienen roll-up (aunque no tengan filas del email pedido). */
export async function listCaptchaRollupDaysDrizzle(
  desde: string,
  hasta: string,
): Promise<string[]> {
  const rows = await getDrizzleDb()
    .selectDistinct({ artDate: captchaUserDayStats.artDate })
    .from(captchaUserDayStats)
    .where(and(gte(captchaUserDayStats.artDate, desde), lte(captchaUserDayStats.artDate, hasta)))
    .orderBy(asc(captchaUserDayStats.artDate));
  return rows.map((row) => row.artDate);
}
