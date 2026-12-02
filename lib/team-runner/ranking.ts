/**
 * Ranking GLOBAL de partidas de Team Runner.
 *
 * Producción: Postgres/Supabase (`team_runner_runs`), una fila por partida.
 * Desarrollo local: si la DB configurada no está disponible, cae a un JSON en
 * `data/team-runner-ranking.json` para poder iterar sin Postgres. El fallback
 * NUNCA se usa en producción.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { isISODate } from "@/lib/domain/date";
import { RUNNER_RANKING_LIMIT } from "./limits";
import { getRunnerRankingDb, insertRunnerRunDb } from "./ranking-db";

export type RunnerRankingEntry = {
  rank: number;
  player: string;
  score: number;
  date: string;
};

export type RunnerRanking = {
  top: RunnerRankingEntry[];
  me: RunnerRankingEntry | null;
  total: number;
};

type StoredScore = {
  player: string;
  key: string;
  score: number;
  date: string;
  runKey?: string;
  createdAt: string;
};

type Store = { scores: StoredScore[] };

let writeQueue: Promise<unknown> = Promise.resolve();

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function cleanName(name: string): string {
  return name.trim().slice(0, 40) || "Jugador";
}

function cleanScore(score: number): number {
  const parsed = Number(score);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.min(100_000, Math.floor(parsed)));
}

function shouldFallbackToJson(): boolean {
  return process.env.NODE_ENV !== "production" && process.env.TEAM_RUNNER_RANKING_NO_FALLBACK !== "1";
}

function filePath(): string {
  return process.env.TEAM_RUNNER_RANKING_FILE ?? path.join(process.cwd(), "data", "team-runner-ranking.json");
}

async function readStore(): Promise<Store> {
  try {
    const raw = await fs.readFile(filePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<Store>;
    return { scores: Array.isArray(parsed.scores) ? parsed.scores : [] };
  } catch {
    return { scores: [] };
  }
}

async function writeStore(store: Store): Promise<void> {
  const file = filePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), "utf8");
  await fs.rename(tmp, file);
}

function rankingFromStore(store: Store, player: string): RunnerRanking {
  const sorted = [...store.scores].sort(
    (a, b) =>
      b.score - a.score ||
      (a.createdAt ?? a.date).localeCompare(b.createdAt ?? b.date),
  );
  const top = sorted.slice(0, RUNNER_RANKING_LIMIT).map((entry, index) => ({
    rank: index + 1,
    player: entry.player,
    score: entry.score,
    date: entry.date,
  }));

  const key = normalizeName(player);
  const bestIndex = sorted.findIndex((entry) => entry.key === key);
  const me =
    bestIndex >= 0
      ? {
          rank: bestIndex + 1,
          player: sorted[bestIndex].player,
          score: sorted[bestIndex].score,
          date: sorted[bestIndex].date,
        }
      : null;

  return { top, me, total: sorted.length };
}

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function submitRunnerScoreJson(input: {
  player: string;
  score: number;
  date: string;
  runKey?: string;
}): Promise<RunnerRanking> {
  const date = isISODate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  const player = cleanName(input.player);
  const key = normalizeName(player);
  const score = cleanScore(input.score);

  return withLock(async () => {
    const store = await readStore();
    const duplicated = input.runKey
      ? store.scores.some((entry) => entry.runKey === input.runKey)
      : false;
    if (!duplicated) {
      store.scores.push({
        player,
        key,
        score,
        date,
        runKey: input.runKey,
        createdAt: new Date().toISOString(),
      });
      await writeStore(store);
    }
    return rankingFromStore(store, player);
  });
}

async function getRunnerRankingJson(player: string): Promise<RunnerRanking> {
  const store = await readStore();
  return rankingFromStore(store, player);
}

export async function submitRunnerScore(input: {
  player: string;
  score: number;
  date: string;
  runKey?: string;
}): Promise<RunnerRanking> {
  const date = isISODate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  const player = cleanName(input.player);
  const key = normalizeName(player);
  const score = cleanScore(input.score);
  const runKey = input.runKey?.trim() || `${key}:${date}:${Date.now()}`;

  try {
    await insertRunnerRunDb({
      playerKey: key,
      playerName: player,
      score,
      runKey,
      playedDate: date,
      createdAt: new Date().toISOString(),
    });
    return await getRunnerRankingDb(key);
  } catch (error) {
    if (!shouldFallbackToJson()) throw error;
    return submitRunnerScoreJson({ player, score, date, runKey });
  }
}

export async function getRunnerRanking(player: string): Promise<RunnerRanking> {
  const key = normalizeName(player);
  try {
    return await getRunnerRankingDb(key);
  } catch (error) {
    if (!shouldFallbackToJson()) throw error;
    return getRunnerRankingJson(player);
  }
}
