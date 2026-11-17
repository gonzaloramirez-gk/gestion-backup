/**
 * Roll-up diario de captcha (libsql). Espejo de captcha-day-stats-drizzle.ts.
 *
 * Una fila por (día ART, email) con lo que la UI necesita cuando el crudo de
 * `captcha_tasks` ya se purgó: conteos por motivo, primera/última hora y los
 * dos histogramas de 30 min. Los promedios NO se persisten.
 */
import type { CaptchaUserDayRollup } from "@/lib/domain/captcha";

import { mutate, query } from "../query";

export type CaptchaDayStatsRow = CaptchaUserDayRollup;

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

type CaptchaDayStatsDbRow = {
  art_date: string;
  email: string;
  taken: number;
  completed: number;
  timed_out: number;
  banned: number;
  other: number;
  reason_counts: string;
  first_claimed_at: string | null;
  first_completed_at: string | null;
  last_completed_at: string | null;
  half_hour_completed: string;
  half_hour_any: string;
};

function toRow(row: CaptchaDayStatsDbRow): CaptchaDayStatsRow {
  return {
    artDate: row.art_date,
    email: row.email,
    taken: Number(row.taken) || 0,
    completed: Number(row.completed) || 0,
    timedOut: Number(row.timed_out) || 0,
    banned: Number(row.banned) || 0,
    other: Number(row.other) || 0,
    reasonCounts: parseReasonCounts(row.reason_counts),
    firstClaimedAt: row.first_claimed_at ?? null,
    firstCompletedAt: row.first_completed_at ?? null,
    lastCompletedAt: row.last_completed_at ?? null,
    halfHourCompleted: parseBuckets(row.half_hour_completed),
    halfHourAny: parseBuckets(row.half_hour_any),
  };
}

/** Reemplaza el día entero (delete + insert): el job es la única escritura y
 * corre una vez por semana, así que la simplicidad gana sobre el upsert. */
export async function replaceCaptchaDayStats(
  artDate: string,
  rows: readonly CaptchaUserDayRollup[],
): Promise<void> {
  await mutate("DELETE FROM captcha_user_day_stats WHERE art_date = ?", [artDate]);
  const computedAt = new Date().toISOString();
  for (const row of rows) {
    await mutate(
      `INSERT INTO captcha_user_day_stats
         (art_date, email, taken, completed, timed_out, banned, other, reason_counts,
          first_claimed_at, first_completed_at, last_completed_at,
          half_hour_completed, half_hour_any, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.artDate,
        row.email,
        row.taken,
        row.completed,
        row.timedOut,
        row.banned,
        row.other,
        JSON.stringify(row.reasonCounts),
        row.firstClaimedAt,
        row.firstCompletedAt,
        row.lastCompletedAt,
        JSON.stringify(row.halfHourCompleted),
        JSON.stringify(row.halfHourAny),
        computedAt,
      ],
    );
  }
}

/** Roll-ups del rango, opcionalmente acotados a un conjunto de emails. */
export async function listCaptchaDayStatsByRange(
  desde: string,
  hasta: string,
  emails?: readonly string[],
): Promise<CaptchaDayStatsRow[]> {
  const keys = emails
    ? [...new Set(emails.map((email) => email.trim().toLowerCase()).filter((key) => key.length > 0))]
    : [];
  if (emails && keys.length === 0) return [];
  const params: Array<string> = [desde, hasta];
  let filter = "";
  if (keys.length > 0) {
    filter = ` AND email IN (${keys.map(() => "?").join(", ")})`;
    params.push(...keys);
  }
  const rows = await query<CaptchaDayStatsDbRow>(
    `SELECT * FROM captcha_user_day_stats
     WHERE art_date >= ? AND art_date <= ?${filter}
     ORDER BY art_date ASC, email ASC`,
    params,
  );
  return rows.map(toRow);
}

/**
 * Purga el crudo anterior a `cutoff` SOLO de los días que ya tienen roll-up.
 * Es el invariante que hace segura la retención: nunca se borra un día que la
 * UI no pueda reconstruir.
 */
export async function pruneCaptchaTasks(cutoff: string): Promise<number> {
  return mutate(
    `DELETE FROM captcha_tasks
     WHERE art_date < ?
       AND EXISTS (
         SELECT 1 FROM captcha_user_day_stats s
         WHERE s.art_date = captcha_tasks.art_date
       )`,
    [cutoff],
  );
}

/** Días del rango que ya tienen roll-up (aunque no tengan filas del email pedido). */
export async function listCaptchaRollupDays(desde: string, hasta: string): Promise<string[]> {
  const rows = await query<{ art_date: string }>(
    `SELECT DISTINCT art_date FROM captcha_user_day_stats
     WHERE art_date >= ? AND art_date <= ?
     ORDER BY art_date ASC`,
    [desde, hasta],
  );
  return rows.map((row) => row.art_date);
}

