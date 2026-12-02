import { randomUUID } from "node:crypto";

import { mutate, query, queryOne } from "@/lib/db/query-switch";
import { RUNNER_RANKING_LIMIT } from "./limits";
import type { RunnerRanking, RunnerRankingEntry } from "./ranking";

type RunRow = {
  player: string;
  score: number;
  date: string;
  created_at: string;
};

export async function insertRunnerRunDb(input: {
  playerKey: string;
  playerName: string;
  score: number;
  runKey: string;
  playedDate: string;
  createdAt: string;
}): Promise<void> {
  const id = randomUUID();
  await mutate(
    {
      libsql: `INSERT OR IGNORE INTO team_runner_runs
        (id, player_key, player_name, score, run_key, played_date, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      supabase: `INSERT INTO team_runner_runs
        (id, player_key, player_name, score, run_key, played_date, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (run_key) DO NOTHING`,
    },
    [id, input.playerKey, input.playerName, input.score, input.runKey, input.playedDate, input.createdAt],
  );
}

export async function getRunnerRankingDb(playerKey: string): Promise<RunnerRanking> {
  const topRows = await query<RunRow>(
    `SELECT player_name AS player, score, played_date AS date, created_at
       FROM team_runner_runs
      ORDER BY score DESC, created_at ASC
      LIMIT ${RUNNER_RANKING_LIMIT}`,
  );
  const best = await queryOne<RunRow>(
    `SELECT player_name AS player, score, played_date AS date, created_at
       FROM team_runner_runs
      WHERE player_key = ?
      ORDER BY score DESC, created_at ASC
      LIMIT 1`,
    [playerKey],
  );
  const totalRow = await queryOne<{ total: number }>(
    `SELECT CAST(COUNT(*) AS INTEGER) AS total FROM team_runner_runs`,
  );

  const top: RunnerRankingEntry[] = topRows.map((row, index) => ({
    rank: index + 1,
    player: row.player,
    score: Number(row.score),
    date: row.date,
  }));

  let me: RunnerRankingEntry | null = null;
  if (best) {
    const rankRow = await queryOne<{ rank: number }>(
      `SELECT CAST(COUNT(*) AS INTEGER) + 1 AS rank
         FROM team_runner_runs
        WHERE score > ? OR (score = ? AND created_at < ?)`,
      [best.score, best.score, best.created_at],
    );
    me = {
      rank: Number(rankRow?.rank ?? 1),
      player: best.player,
      score: Number(best.score),
      date: best.date,
    };
  }

  return { top, me, total: Number(totalRow?.total ?? 0) };
}
