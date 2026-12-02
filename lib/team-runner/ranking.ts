/**
 * Ranking diario de Team Runner — almacenamiento LOCAL de desarrollo.
 *
 * Guarda un JSON en `data/team-runner-ranking.json` para poder probar el top
 * 10 y la posición propia sin depender de la BD (que hoy no está levantada).
 * En producción esto tiene que pasar a una tabla/Storage compartido: el
 * filesystem serverless es efímero y no se comparte entre instancias.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { addDays, isISODate } from "@/lib/domain/date";

export type RunnerRankingEntry = {
  rank: number;
  player: string;
  score: number;
};

export type RunnerRanking = {
  date: string;
  top: RunnerRankingEntry[];
  me: RunnerRankingEntry | null;
  total: number;
};

type StoredScore = {
  player: string;
  key: string;
  score: number;
  date: string;
  updatedAt: string;
};

type Store = { scores: StoredScore[] };

function filePath(): string {
  return process.env.TEAM_RUNNER_RANKING_FILE ?? path.join(process.cwd(), "data", "team-runner-ranking.json");
}
const KEEP_DAYS = 7;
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

function prune(store: Store, date: string): Store {
  const cutoff = addDays(date, -KEEP_DAYS);
  return { scores: store.scores.filter((entry) => entry.date >= cutoff) };
}

function rankingFromStore(store: Store, date: string, player: string): RunnerRanking {
  const day = store.scores
    .filter((entry) => entry.date === date)
    .sort((a, b) => b.score - a.score || a.player.localeCompare(b.player, "es"));
  const top = day.slice(0, 10).map((entry, index) => ({
    rank: index + 1,
    player: entry.player,
    score: entry.score,
  }));
  const key = normalizeName(player);
  const index = day.findIndex((entry) => entry.key === key);
  const me = index >= 0 ? { rank: index + 1, player: day[index].player, score: day[index].score } : null;
  return { date, top, me, total: day.length };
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
}): Promise<RunnerRanking> {
  const date = isISODate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  const player = cleanName(input.player);
  const key = normalizeName(player);
  const score = cleanScore(input.score);

  return withLock(async () => {
    const store = prune(await readStore(), date);
    const existing = store.scores.find((entry) => entry.key === key && entry.date === date);
    if (existing) {
      if (score > existing.score) {
        existing.score = score;
        existing.player = player;
        existing.updatedAt = new Date().toISOString();
      }
    } else {
      store.scores.push({ player, key, score, date, updatedAt: new Date().toISOString() });
    }
    await writeStore(store);
    return rankingFromStore(store, date, player);
  });
}

export async function getRunnerRanking(date: string, player: string): Promise<RunnerRanking> {
  const safeDate = isISODate(date) ? date : new Date().toISOString().slice(0, 10);
  const store = prune(await readStore(), safeDate);
  return rankingFromStore(store, safeDate, player);
}
