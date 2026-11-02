/**
 * Wordle data layer — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/wordle/store.ts: settings (league_meta), the word
 * calendar (daily_words), in-progress plays, final attempts, hints and the
 * league totals. The SQLite functions stay the live path and are reached only
 * through ./wordle-switch.
 *
 * EQUIVALENCE NOTES (explicit dialect decisions):
 * - NO CLIENT PARAMETER. The libsql store takes a `Client` because tests build
 *   an isolated database; Postgres has a single shared ORM handle, so the
 *   facade keeps the parameter for the libsql path and ignores it here.
 * - READ-THEN-WRITE. `upsertDailyWord`, `setLeagueSettings` and
 *   `recordAttempt` are single idempotent statements on both engines, so no
 *   extra arbitration is needed. `reseedUpcomingDailyWords` replaces the future
 *   calendar: DELETE + INSERTs run in ONE transaction, because libsql's
 *   `client.batch()` is atomic and Postgres needs the transaction to match it.
 * - NUMBERS. Counts/sums come back as bigint strings from Postgres; every one
 *   is coerced with `Number`, including `SUM(score)`/`SUM(won)`, which SQLite
 *   returned as numbers.
 * - CASE. `isDatedWord` compares `UPPER(word)` on both engines (no citext
 *   dependency), so old lowercase rows keep matching.
 */
import { and, asc, count, eq, gte, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import {
  attempts,
  dailyWords,
  hints,
  leagueMeta,
  plays,
} from "../drizzle-schema";
import { readDailyEntries } from "@/lib/wordle/store";
import {
  DEFAULT_LEAGUE_SETTINGS,
  type LeagueSettings,
} from "@/lib/wordle/store";
import {
  LEAGUE_START_DATE,
  addDays,
  computeStreak,
  isValidWordFormat,
  isWeekend,
  type DailyEntry,
} from "@/lib/wordle/league";
import type { AttemptRow, TotalRow } from "@/lib/wordle/store";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Settings in force (league_meta). Missing/invalid → default 5/6. */
export async function getLeagueSettingsDrizzle(): Promise<LeagueSettings> {
  const rows = await getDrizzleDb()
    .select({ key: leagueMeta.key, value: leagueMeta.value })
    .from(leagueMeta)
    .where(sql`${leagueMeta.key} IN ('word_length', 'guesses')`);
  const map = new Map(rows.map((row) => [row.key, String(row.value)]));
  const wordLength = Number(map.get("word_length"));
  const guesses = Number(map.get("guesses"));
  return {
    wordLength:
      Number.isInteger(wordLength) && wordLength >= 4 && wordLength <= 6
        ? wordLength
        : DEFAULT_LEAGUE_SETTINGS.wordLength,
    guesses:
      Number.isInteger(guesses) && guesses >= 1 && guesses <= 10 ? guesses : DEFAULT_LEAGUE_SETTINGS.guesses,
  };
}

/** Stores the league rules (upsert in league_meta), atomically. */
export async function setLeagueSettingsDrizzle(settings: LeagueSettings): Promise<void> {
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    for (const [key, value] of [
      ["word_length", String(settings.wordLength)],
      ["guesses", String(settings.guesses)],
    ] as const) {
      await tx
        .insert(leagueMeta)
        .values({ key, value })
        .onConflictDoUpdate({ target: leagueMeta.key, set: { value } });
    }
  });
}

/**
 * Rule change: re-seeds the word calendar FROM `fromPlayDate` (typically the
 * NEXT word — never retroactive) with the new length's corpus. Deletes future
 * words (no play possible) and reinserts in order. Fails when the corpus is
 * missing.
 */
export async function reseedUpcomingDailyWordsDrizzle(
  wordLength: number,
  fromPlayDate: string,
): Promise<{ ok: boolean; error?: string; seeded: number }> {
  const entries = readDailyEntries(wordLength);
  if (entries.length === 0) return { ok: false, error: "missing_words", seeded: 0 };
  const dates: string[] = [];
  let cur = fromPlayDate;
  for (let i = 0; i < entries.length; i++) {
    while (isWeekend(cur)) cur = addDays(cur, 1);
    dates.push(cur);
    cur = addDays(cur, 1);
  }
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    await tx.delete(dailyWords).where(gte(dailyWords.playDate, fromPlayDate));
    for (let i = 0; i < entries.length; i += 500) {
      const chunk = entries.slice(i, i + 500);
      await tx.insert(dailyWords).values(
        chunk.map((entry, offset) => ({
          playDate: dates[i + offset],
          word: entry.word,
          hint: entry.hint,
        })),
      );
    }
  });
  return { ok: true, seeded: entries.length };
}

/**
 * Seeds `daily_words` mapping each entry to a working day from the league
 * start, skipping weekends. Idempotent (the PK conflict is ignored) and uses
 * the corpus of the CURRENT length.
 *
 * Startup guard: when words already exist it does nothing — parsing the JSON
 * and writing a batch on every cold start was the original problem.
 */
export async function seedDailyWordsDrizzle(): Promise<void> {
  const db = getDrizzleDb();
  const existing = await db.select({ n: count() }).from(dailyWords);
  if (Number(existing[0]?.n ?? 0) > 0) return;
  const { wordLength } = await getLeagueSettingsDrizzle();
  const entries = readDailyEntries(wordLength);
  if (entries.length === 0) return;
  let cur = LEAGUE_START_DATE;
  const rows: Array<{ playDate: string; word: string; hint: string }> = [];
  for (const entry of entries) {
    while (isWeekend(cur)) cur = addDays(cur, 1);
    rows.push({ playDate: cur, word: entry.word, hint: entry.hint });
    cur = addDays(cur, 1);
  }
  for (let i = 0; i < rows.length; i += 500) {
    await db.insert(dailyWords).values(rows.slice(i, i + 500)).onConflictDoNothing();
  }
}

/** Daily words ordered by date (the working-day index matches the position). */
export async function readAllDailyWordsDrizzle(): Promise<DailyEntry[]> {
  const rows = await getDrizzleDb()
    .select({ word: dailyWords.word, hint: dailyWords.hint })
    .from(dailyWords)
    .orderBy(asc(dailyWords.playDate));
  return rows.map((row) => ({ word: String(row.word), hint: String(row.hint ?? "") }));
}

export async function getDailyWordByDateDrizzle(playDate: string): Promise<DailyEntry | null> {
  const rows = await getDrizzleDb()
    .select({ word: dailyWords.word, hint: dailyWords.hint })
    .from(dailyWords)
    .where(eq(dailyWords.playDate, playDate));
  const row = rows[0];
  return row ? { word: String(row.word), hint: String(row.hint ?? "") } : null;
}

/**
 * Is the word loaded in `daily_words` for some date? Admin-loaded words are
 * valid guesses even when absent from the dictionary (parity with the clone).
 * Compared normalized: old rows may be lowercase.
 */
export async function isDatedWordDrizzle(word: string): Promise<boolean> {
  const normalized = word.trim().toUpperCase();
  if (!normalized) return false;
  const rows = await getDrizzleDb()
    .select({ hit: sql<number>`1` })
    .from(dailyWords)
    .where(sql`upper(${dailyWords.word}) = ${normalized}`)
    .limit(1);
  return rows.length > 0;
}

/** Upcoming loaded words (>= `desde`), in play order — admin panel. */
export async function listUpcomingDailyWordsDrizzle(
  desde: string,
  limit = 10,
): Promise<Array<{ playDate: string; word: string; hint: string }>> {
  const rows = await getDrizzleDb()
    .select({
      playDate: dailyWords.playDate,
      word: dailyWords.word,
      hint: dailyWords.hint,
    })
    .from(dailyWords)
    .where(gte(dailyWords.playDate, desde))
    .orderBy(asc(dailyWords.playDate))
    .limit(limit);
  return rows.map((row) => ({
    playDate: String(row.playDate),
    word: String(row.word),
    hint: String(row.hint ?? ""),
  }));
}

/**
 * RESET of one match day (production operation triggered from /juridico):
 * deletes results (attempts), in-progress plays and hints of THAT date so
 * everyone can play the day's word again. Other dates and the word are
 * untouched. Returns how many rows each table lost.
 */
export async function deleteDayPlaysDrizzle(
  playDate: string,
): Promise<{ attempts: number; plays: number; hints: number }> {
  const db = getDrizzleDb();
  return db.transaction(async (tx) => {
    const [attemptCount] = await tx
      .select({ n: count() })
      .from(attempts)
      .where(eq(attempts.playDate, playDate));
    const [playCount] = await tx
      .select({ n: count() })
      .from(plays)
      .where(eq(plays.playDate, playDate));
    const [hintCount] = await tx
      .select({ n: count() })
      .from(hints)
      .where(eq(hints.playDate, playDate));
    await tx.delete(attempts).where(eq(attempts.playDate, playDate));
    await tx.delete(plays).where(eq(plays.playDate, playDate));
    await tx.delete(hints).where(eq(hints.playDate, playDate));
    return {
      attempts: Number(attemptCount?.n ?? 0),
      plays: Number(playCount?.n ?? 0),
      hints: Number(hintCount?.n ?? 0),
    };
  });
}

/** Creates/updates the word (and hint) of a date. Error on invalid input. */
export async function upsertDailyWordDrizzle(
  playDate: string,
  word: string,
  hint: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!DATE_RE.test(playDate)) return { ok: false, error: "bad_date" };
  const w = word.trim().toUpperCase();
  // The admin may load ANY supported length (4/5/6, A-Z/Ñ): that day plays with
  // THAT word's length (see `effectiveRules` in the service), so the rules do
  // not need to change first.
  if (![4, 5, 6].some((len) => isValidWordFormat(w, len))) return { ok: false, error: "bad_word" };
  await getDrizzleDb()
    .insert(dailyWords)
    .values({ playDate, word: w, hint: hint.trim() })
    .onConflictDoUpdate({
      target: dailyWords.playDate,
      set: { word: w, hint: hint.trim() },
    });
  return { ok: true };
}

// --- In-progress play (plays) ---

export async function getPlayDrizzle(email: string, playDate: string): Promise<string[]> {
  const rows = await getDrizzleDb()
    .select({ guessesJson: plays.guessesJson })
    .from(plays)
    .where(and(eq(plays.email, email.toLowerCase()), eq(plays.playDate, playDate)));
  const raw = rows[0]?.guessesJson;
  if (!raw) return [];
  try {
    return JSON.parse(String(raw)) as string[];
  } catch {
    return [];
  }
}

export async function savePlayDrizzle(
  email: string,
  playDate: string,
  guesses: string[],
  keyStatus: Record<string, string>,
): Promise<void> {
  void keyStatus; // reserved for future keyboard-state persistence
  const updatedAt = new Date().toISOString();
  const guessesJson = JSON.stringify(guesses);
  await getDrizzleDb()
    .insert(plays)
    .values({
      email: email.toLowerCase(),
      playDate,
      guessesJson,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: [plays.email, plays.playDate],
      set: { guessesJson, updatedAt },
    });
}

/**
 * Daily cleanup of in-progress progress: `plays` only makes sense for the
 * current match day (results live in `attempts` and are NOT touched). Deleting
 * everything that is not `playDate` keeps an abandoned yesterday game from
 * reappearing today.
 */
export async function pruneStalePlaysDrizzle(playDate: string): Promise<number> {
  const rows = await getDrizzleDb()
    .delete(plays)
    .where(sql`${plays.playDate} <> ${playDate}`)
    .returning({ email: plays.email });
  return rows.length;
}

// --- Final result (attempts) ---

export async function getAttemptDrizzle(email: string, playDate: string): Promise<AttemptRow | null> {
  const rows = await getDrizzleDb()
    .select({
      email: attempts.email,
      playDate: attempts.playDate,
      attemptsUsed: attempts.attemptsUsed,
      won: attempts.won,
      score: attempts.score,
      hintUsed: attempts.hintUsed,
      guessesJson: attempts.guessesJson,
      solution: dailyWords.word,
    })
    .from(attempts)
    .leftJoin(dailyWords, eq(dailyWords.playDate, attempts.playDate))
    .where(and(eq(attempts.email, email.toLowerCase()), eq(attempts.playDate, playDate)));
  const row = rows[0];
  if (!row) return null;
  let guesses: string[] = [];
  try {
    const parsed = JSON.parse(String(row.guessesJson ?? "[]"));
    if (Array.isArray(parsed)) guesses = parsed.map((guess) => String(guess));
  } catch {
    guesses = [];
  }
  return {
    email: String(row.email),
    play_date: String(row.playDate),
    attempts_used: Number(row.attemptsUsed),
    won: Number(row.won),
    score: Number(row.score),
    hint_used: Number(row.hintUsed ?? 0),
    solution: row.solution == null ? null : String(row.solution),
    guesses,
  };
}

export async function recordWinDrizzle(
  email: string,
  playDate: string,
  attemptsUsed: number,
  score: number,
  hintUsed: boolean,
  solution: string,
  guesses: string[],
): Promise<void> {
  await recordAttemptDrizzle(email, playDate, attemptsUsed, true, score, hintUsed, guesses);
  void solution; // the solution is derived from daily_words; never stored per player
}

/** Registers the day's FINAL attempt (win or loss). Idempotent by (email, date). */
export async function recordAttemptDrizzle(
  email: string,
  playDate: string,
  attemptsUsed: number,
  won: boolean,
  score: number,
  hintUsed: boolean,
  guesses: string[],
): Promise<void> {
  await getDrizzleDb()
    .insert(attempts)
    .values({
      email: email.toLowerCase(),
      playDate,
      guessesJson: JSON.stringify(guesses),
      attemptsUsed,
      won: won ? 1 : 0,
      score,
      hintUsed: hintUsed ? 1 : 0,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing();
}

// --- Hints ---

export async function hasHintDrizzle(email: string, playDate: string): Promise<boolean> {
  const rows = await getDrizzleDb()
    .select({ hit: sql<number>`1` })
    .from(hints)
    .where(and(eq(hints.email, email.toLowerCase()), eq(hints.playDate, playDate)))
    .limit(1);
  return rows.length > 0;
}

export async function claimHintDrizzle(email: string, playDate: string): Promise<void> {
  await getDrizzleDb()
    .insert(hints)
    .values({ email: email.toLowerCase(), playDate, createdAt: new Date().toISOString() })
    .onConflictDoNothing();
}

// --- Ranking ---

export async function getTotalsDrizzle(): Promise<TotalRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      email: attempts.email,
      total: sql<string>`coalesce(sum(${attempts.score}), 0)`,
      played: sql<string>`count(*)`,
      wins: sql<string>`coalesce(sum(${attempts.won}), 0)`,
    })
    .from(attempts)
    .groupBy(attempts.email)
    .orderBy(
      sql`coalesce(sum(${attempts.score}), 0) desc`,
      sql`coalesce(sum(${attempts.won}), 0) desc`,
    );
  const winDates = await getWinDatesByEmailDrizzle();
  return rows.map((row) => {
    const email = String(row.email);
    return {
      email,
      total: Number(row.total ?? 0),
      played: Number(row.played ?? 0),
      wins: Number(row.wins ?? 0),
      streak: streakOf(winDates.get(email)),
    };
  });
}

async function getWinDatesByEmailDrizzle(): Promise<Map<string, string[]>> {
  const rows = await getDrizzleDb()
    .select({ email: attempts.email, playDate: attempts.playDate })
    .from(attempts)
    .where(eq(attempts.won, 1))
    .orderBy(sql`${attempts.playDate} desc`);
  const map = new Map<string, string[]>();
  for (const row of rows) {
    const email = String(row.email);
    const list = map.get(email) ?? [];
    list.push(String(row.playDate));
    map.set(email, list);
  }
  return map;
}

function streakOf(dates: string[] | undefined): number {
  if (!dates) return 0;
  return computeStreak(new Set(dates));
}

/** Final attempts of ONE match day in podium order (wins, attempts, score). */
export async function listDailyLeaderboardDrizzle(
  playDate: string,
): Promise<Array<{ email: string; attempts_used: number; won: number; score: number }>> {
  const rows = await getDrizzleDb()
    .select({
      email: attempts.email,
      attemptsUsed: attempts.attemptsUsed,
      won: attempts.won,
      score: attempts.score,
    })
    .from(attempts)
    .where(eq(attempts.playDate, playDate))
    .orderBy(
      sql`${attempts.won} desc`,
      sql`${attempts.attemptsUsed} asc`,
      sql`${attempts.score} desc`,
    );
  return rows.map((row) => ({
    email: String(row.email),
    attempts_used: Number(row.attemptsUsed),
    won: Number(row.won),
    score: Number(row.score),
  }));
}
