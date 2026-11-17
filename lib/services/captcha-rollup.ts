/**
 * Roll-up diario de captcha + retención del crudo.
 *
 * POR QUÉ EXISTE
 * `captcha_tasks` crece ~7 MB/semana y no tenía retención. El crudo se conserva
 * 14 días; lo anterior lo sirve `captcha_user_day_stats` (una fila por día ART
 * y email) con todo lo que la UI muestra: conteos por motivo, primera/última
 * hora y los dos histogramas de 30 min. Los promedios no se persisten: cuando
 * la ventana todavía tiene crudo se derivan en caliente; cuando no, la UI
 * muestra "—".
 *
 * REGLAS
 * - Corte: `CAPTCHA_ROLLUP_START`. Nada anterior se rollupea (esa historia ya
 *   estaba fuera del alcance de la iteración).
 * - El purge SOLO borra días que ya tienen roll-up: nunca se pierde un día que
 *   la UI no pueda reconstruir.
 * - La lectura prefiere el crudo día por día. Si el rango entero tiene crudo,
 *   los stats salen del MISMO `aggregateCaptchaUserDay` que usa la página hoy:
 *   paridad byte a byte, no "equivalente".
 */
import {
  aggregateCaptchaUserDay,
  emptyHalfHourBuckets,
  foldCaptchaUserDayRollup,
  mergeCaptchaDayRollups,
  type CaptchaRangeSummary,
  type CaptchaTaskRaw,
  type CaptchaUserDayRollup,
} from "@/lib/domain/captcha";
import { addDays, eachDateInRange, toArgDate } from "@/lib/domain/date";
import {
  listCaptchaDayStatsByRange,
  pruneCaptchaTasks,
  replaceCaptchaDayStats,
} from "@/lib/db/repos/captcha-day-stats-switch";
import {
  listCaptchaTasksByDate,
  listCaptchaTasksByRange,
  listCaptchaTasksByRangeForEmails,
  type CaptchaTaskRow,
} from "@/lib/db/repos/captcha-tasks-switch";

/** Primer día de la iteración: nada anterior se rollupea. */
export const CAPTCHA_ROLLUP_START = "2026-11-16";

/** Días de crudo que se conservan antes de purgar. */
export const CAPTCHA_RAW_RETENTION_DAYS = 14;

/** Ventana de recompute del job semanal: se rehace de más para auto-reparar. */
export const CAPTCHA_ROLLUP_WINDOW_DAYS = 21;

export type CaptchaRollupResult = {
  from: string;
  to: string;
  days: number;
  rows: number;
};

function toRaw(row: CaptchaTaskRow): CaptchaTaskRaw {
  return {
    id: row.id,
    phone_id: row.phone_id,
    host: row.host,
    provider: row.provider,
    completion_reason: row.completion_reason,
    completed_by: row.completed_by,
    created_at: row.created_at ?? 0,
    claimed_at: row.claimed_at,
    completed_at: row.completed_at,
  };
}

function minIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

/**
 * Recomputa el roll-up de cada día del rango (idempotente). Un día sin crudo
 * produce cero filas, así que no queda "marcado" y el purge no lo toca.
 */
export async function rollupCaptchaDays(
  hasta: string,
  options: { from?: string; days?: number } = {},
): Promise<CaptchaRollupResult> {
  const days = options.days ?? CAPTCHA_ROLLUP_WINDOW_DAYS;
  let from = options.from ?? addDays(hasta, -(days - 1));
  if (from < CAPTCHA_ROLLUP_START) from = CAPTCHA_ROLLUP_START;
  if (from > hasta) return { from, to: hasta, days: 0, rows: 0 };

  let processed = 0;
  let rows = 0;
  for (const date of eachDateInRange(from, hasta)) {
    const raw = await listCaptchaTasksByDate(date);
    const fold = foldCaptchaUserDayRollup(raw, date);
    await replaceCaptchaDayStats(date, fold);
    rows += fold.length;
    processed += 1;
  }
  return { from, to: hasta, days: processed, rows };
}

/** Purga el crudo anterior a la ventana de retención (solo días con roll-up). */
export async function pruneCaptchaRaw(
  now: Date = new Date(),
): Promise<{ cutoff: string; deleted: number }> {
  const cutoff = addDays(toArgDate(now.toISOString()), -CAPTCHA_RAW_RETENTION_DAYS);
  const deleted = await pruneCaptchaTasks(cutoff);
  return { cutoff, deleted };
}

/**
 * Resumen por email de un rango ART cerrado, mezclando crudo y roll-up.
 *
 * Día con crudo → crudo. Día sin crudo pero con roll-up → roll-up. Día con
 * ninguno → vacío. Si TODO el rango tiene crudo, los conteos y promedios salen
 * del agregador de siempre (paridad exacta con la UI actual).
 */
export async function readCaptchaRangeSummaries(
  desde: string,
  hasta: string,
  options: { emails?: readonly string[] } = {},
): Promise<CaptchaRangeSummary[]> {
  const emails = options.emails;
  const [rawRows, rollupRows] = await Promise.all([
    emails && emails.length > 0
      ? listCaptchaTasksByRangeForEmails(desde, hasta, [...emails])
      : listCaptchaTasksByRange(desde, hasta),
    listCaptchaDayStatsByRange(desde, hasta, emails),
  ]);

  const rawByDay = new Map<string, CaptchaTaskRow[]>();
  for (const row of rawRows) {
    const group = rawByDay.get(row.art_date);
    if (group) group.push(row);
    else rawByDay.set(row.art_date, [row]);
  }
  const rollupOnly = rollupRows.filter((row) => !rawByDay.has(row.artDate));

  const folded: CaptchaUserDayRollup[] = [];
  for (const [artDate, rows] of rawByDay) folded.push(...foldCaptchaUserDayRollup(rows, artDate));
  folded.push(...rollupOnly);

  const merged = mergeCaptchaDayRollups(folded);
  // Los promedios se pueden calcular SOLO para un email cuyos días del rango
  // salieron todos de crudo. Si el email aparece en un día que ya vive en el
  // roll-up, su promedio exacto no existe y la UI muestra "—".
  const exact = aggregateCaptchaUserDay(rawRows.map(toRaw));
  const exactByEmail = new Map(exact.map((entry) => [entry.email, entry]));
  const rollupOnlyEmails = new Set(rollupOnly.map((entry) => entry.email));

  return merged.map((entry) => {
    const fromRollup = rollupOnlyEmails.has(entry.email);
    const known = fromRollup ? undefined : exactByEmail.get(entry.email);
    return {
      email: entry.email,
      taken: known?.taken ?? entry.taken,
      completed: known?.completed ?? entry.completed,
      timedOut: known?.timedOut ?? entry.timedOut,
      banned: known?.banned ?? entry.banned,
      other: known?.other ?? entry.other,
      firstSeenIso:
        known?.firstSeenIso ?? minIso(entry.firstClaimedAt, entry.firstCompletedAt),
      avgWaitSeconds: known?.avgWaitSeconds ?? null,
      avgResolveSeconds: known?.avgResolveSeconds ?? null,
      reasonCounts: entry.reasonCounts,
      firstClaimedIso: entry.firstClaimedAt,
      firstCompletedIso: entry.firstCompletedAt,
      lastCompletedIso: entry.lastCompletedAt,
      halfHourCompleted: entry.halfHourCompleted,
      halfHourAny: entry.halfHourAny,
      hasAverages: !fromRollup,
    };
  });
}

/** Resumen vacío (mismo shape) para un email sin actividad en el rango. */
export function emptyCaptchaRangeSummary(email: string): CaptchaRangeSummary {
  return {
    email,
    taken: 0,
    completed: 0,
    timedOut: 0,
    banned: 0,
    other: 0,
    firstSeenIso: null,
    avgWaitSeconds: null,
    avgResolveSeconds: null,
    reasonCounts: {},
    firstClaimedIso: null,
    firstCompletedIso: null,
    lastCompletedIso: null,
    halfHourCompleted: emptyHalfHourBuckets(),
    halfHourAny: emptyHalfHourBuckets(),
    hasAverages: true,
  };
}
