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
 * - Corte: `CAPTCHA_ROLLUP_START` (primer día con crudo). La semana ART en
 *   curso se lee del crudo; las semanas anteriores, del roll-up.
 * - El purge SOLO borra días que ya tienen roll-up: nunca se pierde un día que
 *   la UI no pueda reconstruir.
 * - Si un rango cae entero en la semana en curso, los stats salen del MISMO
 *   `aggregateCaptchaUserDay` que usaba la página: paridad byte a byte.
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
import { addDays, eachDateInRange, startOfWeekISO, toArgDate, todayISO } from "@/lib/domain/date";
import { withReadCache } from "@/lib/db/read-cache";
import {
  listCaptchaDayStatsByRange,
  listCaptchaRollupDays,
  pruneCaptchaTasks,
  replaceCaptchaDayStats,
} from "@/lib/db/repos/captcha-day-stats-switch";
import {
  listCaptchaTasksByDate,
  listCaptchaTasksByRange,
  listCaptchaTasksByRangeForEmails,
  type CaptchaTaskRow,
} from "@/lib/db/repos/captcha-tasks-switch";

/** Primer día con crudo: desde acá existe roll-up (el backfill cubre el resto). */
export const CAPTCHA_ROLLUP_START = "2026-10-07";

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
    // Día sin crudo pero con roll-up = día YA purgado: el roll-up es la única
    // copia. Recalcularlo desde cero lo borraría (replace hace DELETE+INSERT),
    // así que un script corrido después de la purga no puede pisarlo.
    if (raw.length === 0 && (await listCaptchaRollupDays(date, date)).length > 0) continue;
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
/** Corre el fetch crudo respetando el filtro opcional de emails. */
async function listRawRange(
  from: string,
  to: string,
  emails?: readonly string[],
): Promise<CaptchaTaskRow[]> {
  return emails && emails.length > 0
    ? listCaptchaTasksByRangeForEmails(from, to, [...emails])
    : listCaptchaTasksByRange(from, to);
}

/** Agrupa días ordenados en tramos contiguos (para no pedir de más). */
function contiguousRuns(dates: readonly string[]): Array<{ from: string; to: string }> {
  const runs: Array<{ from: string; to: string }> = [];
  for (const date of dates) {
    const last = runs[runs.length - 1];
    if (last && addDays(last.to, 1) === date) last.to = date;
    else runs.push({ from: date, to: date });
  }
  return runs;
}

/**
 * Resumen por email de un rango ART cerrado.
 *
 * CORTE SEMANAL (regla de producto):
 * - Días de la semana ART actual (lunes→domingo): se leen del CRUDO, que es lo
 *   único que todavía cambia.
 * - Días de semanas anteriores: se leen del ROLL-UP.
 * - Excepción: un día anterior sin roll-up todavía (el finde que el job del
 *   viernes aún no procesó, o un backfill incompleto) cae al crudo. Así la UI
 *   nunca muestra un hueco.
 *
 * Los promedios solo existen para emails cuyos días del rango salieron todos de
 * crudo: el roll-up no persiste espera/resuelve.
 */
/**
 * Fase 2 CPU Vercel (2026-12): misma lectura a través de withReadCache
 * (version-keyed + TTL). La semana en curso se fold-ea desde el crudo en
 * cada request; con 850 visitas/12h a /mis-tareas/captchas ese fold era el
 * trabajo repetido. La clave incluye el "hoy" efectivo (corte semanal ART).
 */
export async function readCaptchaRangeSummaries(
  desde: string,
  hasta: string,
  options: { emails?: readonly string[]; today?: string } = {},
): Promise<CaptchaRangeSummary[]> {
  return withReadCache(
    "readCaptchaRangeSummaries",
    [desde, hasta, options.emails ?? null, options.today ?? todayISO()],
    () => readCaptchaRangeSummariesUncached(desde, hasta, options),
  );
}

async function readCaptchaRangeSummariesUncached(
  desde: string,
  hasta: string,
  options: { emails?: readonly string[]; today?: string } = {},
): Promise<CaptchaRangeSummary[]> {
  const emails = options.emails;
  const weekStart = startOfWeekISO(options.today ?? todayISO());
  const previousTo = addDays(weekStart, -1);

  const previous = desde <= previousTo
    ? { from: desde, to: hasta < previousTo ? hasta : previousTo }
    : null;
  const current = hasta >= weekStart
    ? { from: desde > weekStart ? desde : weekStart, to: hasta }
    : null;

  const [previousRollups, currentRaw, coveredDays] = await Promise.all([
    previous ? listCaptchaDayStatsByRange(previous.from, previous.to, emails) : [],
    current ? listRawRange(current.from, current.to, emails) : [],
    previous ? listCaptchaRollupDays(previous.from, previous.to) : [],
  ]);

  // Días anteriores que todavía no tienen roll-up: se sirven del crudo.
  const covered = new Set(coveredDays);
  const missingDays = previous
    ? eachDateInRange(previous.from, previous.to).filter((date) => !covered.has(date))
    : [];
  const fallbackRows: CaptchaTaskRow[] = [];
  for (const run of contiguousRuns(missingDays)) {
    fallbackRows.push(...(await listRawRange(run.from, run.to, emails)));
  }

  const rawRows = [...currentRaw, ...fallbackRows];
  const rawByDay = new Map<string, CaptchaTaskRow[]>();
  for (const row of rawRows) {
    const group = rawByDay.get(row.art_date);
    if (group) group.push(row);
    else rawByDay.set(row.art_date, [row]);
  }

  const folded: CaptchaUserDayRollup[] = [];
  for (const [artDate, rows] of rawByDay) folded.push(...foldCaptchaUserDayRollup(rows, artDate));
  folded.push(...previousRollups);

  const merged = mergeCaptchaDayRollups(folded);
  const exact = aggregateCaptchaUserDay(rawRows.map(toRaw));
  const exactByEmail = new Map(exact.map((entry) => [entry.email, entry]));
  // Un email con datos en una semana servida por el roll-up no tiene promedio
  // exacto para el rango.
  const rollupEmails = new Set(previousRollups.map((entry) => entry.email));

  return merged.map((entry) => {
    const fromRollup = rollupEmails.has(entry.email);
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
