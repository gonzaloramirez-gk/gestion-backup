/**
 * Ranking GLOBAL de partidas de Team Runner.
 *
 * Producción: Postgres/Supabase (`team_runner_runs`), una fila por partida.
 * Desarrollo local: si la DB configurada no está disponible, cae a un JSON en
 * `data/team-runner-ranking.json` para poder iterar sin Postgres. El fallback
 * NUNCA se usa en producción.
 *
 * La clave del jugador (`playerKey`) es la identidad de la CUENTA (user:<id> o
 * person:<id>), nunca el nombre visible: así cada cuenta logueada tiene su
 * propio juego/resultado y dos personas con el mismo nombre no colisionan.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { isISODate } from "@/lib/domain/date";
import { RUNNER_RANKING_LIMIT } from "./limits";
import { formatPlayerName } from "./format";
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

function cleanName(name: string): string {
  return formatPlayerName(name);
}

function cleanKey(key: string): string {
  return key.trim().toLowerCase().slice(0, 80) || "anon";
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

function rankingFromStore(store: Store, playerKey: string): RunnerRanking {
  // Una entrada por jugador: su mejor partida (score más alto; empate, la más vieja).
  const bestByKey = new Map<string, StoredScore>();
  for (const entry of store.scores) {
    const current = bestByKey.get(entry.key);
    if (
      !current ||
      entry.score > current.score ||
      (entry.score === current.score &&
        (entry.createdAt ?? entry.date) < (current.createdAt ?? current.date))
    ) {
      bestByKey.set(entry.key, entry);
    }
  }
  const sorted = [...bestByKey.values()].sort(
    (a, b) =>
      b.score - a.score ||
      (a.createdAt ?? a.date).localeCompare(b.createdAt ?? b.date),
  );
  const top = sorted.slice(0, RUNNER_RANKING_LIMIT).map((entry, index) => ({
    rank: index + 1,
    player: formatPlayerName(entry.player),
    score: entry.score,
    date: entry.date,
  }));

  const bestIndex = sorted.findIndex((entry) => entry.key === playerKey);
  const me =
    bestIndex >= 0
      ? {
          rank: bestIndex + 1,
          player: formatPlayerName(sorted[bestIndex].player),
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
  playerKey: string;
  player: string;
  score: number;
  date: string;
  runKey?: string;
}): Promise<RunnerRanking> {
  const date = isISODate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  const player = cleanName(input.player);
  const key = cleanKey(input.playerKey);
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
    return rankingFromStore(store, key);
  });
}

function isMissingTableError(error: unknown): boolean {
  const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code
    ?? (error as { code?: string })?.code;
  return code === "42P01" || /relation .* does not exist/i.test(String((error as Error)?.message ?? ""));
}

const EMPTY_RANKING: RunnerRanking = { top: [], me: null, total: 0 };

async function getRunnerRankingJson(playerKey: string): Promise<RunnerRanking> {
  const store = await readStore();
  return rankingFromStore(store, cleanKey(playerKey));
}

export async function submitRunnerScore(input: {
  playerKey: string;
  player: string;
  score: number;
  date: string;
  runKey?: string;
}): Promise<RunnerRanking> {
  const date = isISODate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  const player = cleanName(input.player);
  const playerKey = cleanKey(input.playerKey);
  const score = cleanScore(input.score);
  const runKey = input.runKey?.trim() || `${playerKey}:${date}:${Date.now()}`;

  try {
    await insertRunnerRunDb({
      playerKey,
      playerName: player,
      score,
      runKey,
      playedDate: date,
      createdAt: new Date().toISOString(),
    });
    return await getRunnerRankingDb(playerKey);
  } catch (error) {
    if (isMissingTableError(error)) return EMPTY_RANKING;
    if (!shouldFallbackToJson()) throw error;
    return submitRunnerScoreJson({ playerKey, player, score, date, runKey });
  }
}

export async function getRunnerRanking(playerKey: string): Promise<RunnerRanking> {
  const key = cleanKey(playerKey);
  try {
    return await getRunnerRankingDb(key);
  } catch (error) {
    if (isMissingTableError(error)) return EMPTY_RANKING;
    if (!shouldFallbackToJson()) throw error;
    return getRunnerRankingJson(key);
  }
}
