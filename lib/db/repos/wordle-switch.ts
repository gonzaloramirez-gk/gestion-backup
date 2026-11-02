/**
 * wordle switched facade — same public API as lib/wordle/store.ts.
 *
 * Delegates to ./wordle-drizzle when DB_DRIVER=supabase, otherwise to
 * lib/wordle/store (libsql, default). Keep in lockstep with store.ts (the
 * behavioral source of truth).
 *
 * WHY THE CLIENT PARAMETER STAYS: the libsql store takes the tracker client so
 * tests can build an isolated database. The Postgres implementation has a single
 * shared ORM handle and ignores it, so the signatures keep the parameter and
 * callers keep passing whatever `getWordleLibsqlClient()` returned — which is
 * `null` under DB_DRIVER=supabase.
 *
 * This module is the ONLY place allowed to reach the libsql engine for the
 * wordle domain (tests/db-driver-boundaries.test.ts enforces it): the live
 * modules and the app import the facade, never lib/db/connection.
 */
import type { Client } from "@libsql/client";

import * as live from "@/lib/wordle/store";
import type { DailyEntry } from "@/lib/wordle/league";
import type { AttemptRow, LeagueSettings, TotalRow } from "@/lib/wordle/store";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

function requireClient(client: Client | null): Client {
  if (!client) {
    throw new Error("wordle: el camino libsql necesita un cliente; getWordleLibsqlClient() devolvió null");
  }
  return client;
}

export type { AttemptRow, LeagueSettings, TotalRow };

export { defaultGuessesFor, readDailyEntries } from "@/lib/wordle/store";

/**
 * The tracker's libsql client, or `null` when the driver is Postgres.
 *
 * Only this switch-layer module may import `lib/db/connection`; returning null
 * (instead of opening a connection nobody will use) is what keeps a Supabase
 * deploy from touching Turso at all.
 */
export async function getWordleLibsqlClient(): Promise<Client | null> {
  if (useSupabase()) return null;
  const { getDb } = await import("../connection");
  return getDb();
}

export async function getLeagueSettings(client: Client | null): Promise<LeagueSettings> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.getLeagueSettingsDrizzle();
  }
  return live.getLeagueSettings(requireClient(client));
}

export async function setLeagueSettings(client: Client | null, settings: LeagueSettings): Promise<void> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.setLeagueSettingsDrizzle(settings);
  }
  return live.setLeagueSettings(requireClient(client), settings);
}

export async function reseedUpcomingDailyWords(
  client: Client | null,
  wordLength: number,
  fromPlayDate: string,
): Promise<{ ok: boolean; error?: string; seeded: number }> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.reseedUpcomingDailyWordsDrizzle(wordLength, fromPlayDate);
  }
  return live.reseedUpcomingDailyWords(requireClient(client), wordLength, fromPlayDate);
}

export async function seedDailyWords(client: Client | null): Promise<void> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.seedDailyWordsDrizzle();
  }
  return live.seedDailyWords(requireClient(client));
}

export async function readAllDailyWords(client: Client | null): Promise<DailyEntry[]> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.readAllDailyWordsDrizzle();
  }
  return live.readAllDailyWords(requireClient(client));
}

export async function getDailyWordByDate(client: Client | null, playDate: string): Promise<DailyEntry | null> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.getDailyWordByDateDrizzle(playDate);
  }
  return live.getDailyWordByDate(requireClient(client), playDate);
}

export async function isDatedWord(client: Client | null, word: string): Promise<boolean> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.isDatedWordDrizzle(word);
  }
  return live.isDatedWord(requireClient(client), word);
}

export async function listUpcomingDailyWords(
  client: Client | null,
  desde: string,
  limit = 10,
): Promise<Array<{ playDate: string; word: string; hint: string }>> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.listUpcomingDailyWordsDrizzle(desde, limit);
  }
  return live.listUpcomingDailyWords(requireClient(client), desde, limit);
}

export async function deleteDayPlays(
  client: Client | null,
  playDate: string,
): Promise<{ attempts: number; plays: number; hints: number }> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.deleteDayPlaysDrizzle(playDate);
  }
  return live.deleteDayPlays(requireClient(client), playDate);
}

export async function upsertDailyWord(
  client: Client | null,
  playDate: string,
  word: string,
  hint: string,
): Promise<{ ok: boolean; error?: string }> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.upsertDailyWordDrizzle(playDate, word, hint);
  }
  return live.upsertDailyWord(requireClient(client), playDate, word, hint);
}

export async function getPlay(client: Client | null, email: string, playDate: string): Promise<string[]> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.getPlayDrizzle(email, playDate);
  }
  return live.getPlay(requireClient(client), email, playDate);
}

export async function savePlay(
  client: Client | null,
  email: string,
  playDate: string,
  guesses: string[],
  keyStatus: Record<string, string>,
): Promise<void> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.savePlayDrizzle(email, playDate, guesses, keyStatus);
  }
  return live.savePlay(requireClient(client), email, playDate, guesses, keyStatus);
}

export async function pruneStalePlays(client: Client | null, playDate: string): Promise<number> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.pruneStalePlaysDrizzle(playDate);
  }
  return live.pruneStalePlays(requireClient(client), playDate);
}

export async function getAttempt(
  client: Client | null,
  email: string,
  playDate: string,
): Promise<AttemptRow | null> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.getAttemptDrizzle(email, playDate);
  }
  return live.getAttempt(requireClient(client), email, playDate);
}

export async function recordWin(
  client: Client | null,
  email: string,
  playDate: string,
  attemptsUsed: number,
  score: number,
  hintUsed: boolean,
  solution: string,
  guesses: string[],
): Promise<void> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.recordWinDrizzle(email, playDate, attemptsUsed, score, hintUsed, solution, guesses);
  }
  return live.recordWin(requireClient(client), email, playDate, attemptsUsed, score, hintUsed, solution, guesses);
}

export async function recordAttempt(
  client: Client | null,
  email: string,
  playDate: string,
  attemptsUsed: number,
  won: boolean,
  score: number,
  hintUsed: boolean,
  guesses: string[],
): Promise<void> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.recordAttemptDrizzle(email, playDate, attemptsUsed, won, score, hintUsed, guesses);
  }
  return live.recordAttempt(requireClient(client), email, playDate, attemptsUsed, won, score, hintUsed, guesses);
}

export async function hasHint(client: Client | null, email: string, playDate: string): Promise<boolean> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.hasHintDrizzle(email, playDate);
  }
  return live.hasHint(requireClient(client), email, playDate);
}

export async function claimHint(client: Client | null, email: string, playDate: string): Promise<void> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.claimHintDrizzle(email, playDate);
  }
  return live.claimHint(requireClient(client), email, playDate);
}

export async function getTotals(client: Client | null): Promise<TotalRow[]> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.getTotalsDrizzle();
  }
  return live.getTotals(requireClient(client));
}

export async function listDailyLeaderboard(
  client: Client | null,
  playDate: string,
): Promise<Array<{ email: string; attempts_used: number; won: number; score: number }>> {
  if (useSupabase()) {
    const mod = await import("./wordle-drizzle");
    return mod.listDailyLeaderboardDrizzle(playDate);
  }
  return live.listDailyLeaderboard(requireClient(client), playDate);
}
