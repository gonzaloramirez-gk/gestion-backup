/**
 * Ranking GLOBAL de partidas de Team Runner — almacenamiento LOCAL de dev.
 *
 * Guarda un JSON en `data/team-runner-ranking.json`. Cada partida terminada es
 * una entrada; el top 10 es global (todas las fechas) y `me` es la mejor
 * partida del jugador. En producción esto pasa a DB; el filesystem serverless
 * es efímero y no se comparte entre instancias.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { isISODate } from "@/lib/domain/date";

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

function filePath(): string {
  return process.env.TEAM_RUNNER_RANKING_FILE ?? path.join(process.cwd(), "data", "team-runner-ranking.json");
}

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
  const top = sorted.slice(0, 10).map((entry, index) => ({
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

export async function getRunnerRanking(player: string): Promise<RunnerRanking> {
  const store = await readStore();
  return rankingFromStore(store, player);
}
