import { randomUUID } from "node:crypto";

import { mutate, query, queryOne } from "@/lib/db/query-switch";
import { RUNNER_RANKING_LIMIT } from "./limits";
import { formatPlayerName } from "./format";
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

/**
 * Reserva un intento del día insertando una fila con score 0 (idempotente por
 * run_key). Devuelve cuántos intentos quedan usados tras la reserva. No inserta
 * si ya se alcanzó el máximo.
 */
export async function reserveRunnerAttemptDb(input: {
  playerKey: string;
  playerName: string;
  playDate: string;
  runKey: string;
  maxAttempts: number;
}): Promise<{ used: number; reserved: boolean }> {
  const row = await queryOne<{ n: number }>(
    `SELECT CAST(COUNT(*) AS INTEGER) AS n
       FROM team_runner_runs
      WHERE player_key = ? AND played_date = ?`,
    [input.playerKey, input.playDate],
  );
  const used = Number(row?.n ?? 0);
  if (used >= input.maxAttempts) return { used, reserved: false };

  await mutate(
    {
      libsql: `INSERT OR IGNORE INTO team_runner_runs
        (id, player_key, player_name, score, run_key, played_date, created_at)
        VALUES (?, ?, ?, 0, ?, ?, ?)`,
      supabase: `INSERT INTO team_runner_runs
        (id, player_key, player_name, score, run_key, played_date, created_at)
        VALUES (?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT (run_key) DO NOTHING`,
    },
    [randomUUID(), input.playerKey, input.playerName, input.runKey, input.playDate, new Date().toISOString()],
  );
  return { used: used + 1, reserved: true };
}

/** Actualiza el score de un intento ya reservado. */
export async function finishRunnerRunDb(input: {
  playerKey: string;
  runKey: string;
  score: number;
}): Promise<void> {
  await mutate(
    `UPDATE team_runner_runs
        SET score = ?
      WHERE run_key = ? AND player_key = ?`,
    [input.score, input.runKey, input.playerKey],
  );
}

/** Estado del día para un jugador: intentos usados y mejor score histórico. */
export async function getRunnerDayStateDb(
  playerKey: string,
  playDate: string,
): Promise<{ used: number; best: number }> {
  const [usedRow, bestRow] = await Promise.all([
    queryOne<{ n: number }>(
      `SELECT CAST(COUNT(*) AS INTEGER) AS n
         FROM team_runner_runs
        WHERE player_key = ? AND played_date = ?`,
      [playerKey, playDate],
    ),
    queryOne<{ best: number | null }>(
      `SELECT MAX(score) AS best FROM team_runner_runs WHERE player_key = ?`,
      [playerKey],
    ),
  ]);
  return { used: Number(usedRow?.n ?? 0), best: Number(bestRow?.best ?? 0) };
}

export async function getRunnerRankingDb(playerKey: string): Promise<RunnerRanking> {
  // Una entrada por jugador (su mejor partida con score > 0). Las reservas en
  // score 0 no cuentan para el ranking. ROW_NUMBER() funciona en SQLite/libsql
  // y Postgres sin variantes de dialecto.
  const topRows = await query<RunRow>(
    `SELECT player, score, date, created_at
       FROM (
         SELECT player_name AS player, score, played_date AS date, created_at,
                ROW_NUMBER() OVER (
                  PARTITION BY player_key
                  ORDER BY score DESC, created_at ASC
                ) AS rn
           FROM team_runner_runs
          WHERE score > 0
       ) ranked
      WHERE rn = 1
      ORDER BY score DESC, created_at ASC
      LIMIT ${RUNNER_RANKING_LIMIT}`,
  );
  const best = await queryOne<RunRow>(
    `SELECT player_name AS player, score, played_date AS date, created_at
       FROM team_runner_runs
      WHERE player_key = ? AND score > 0
      ORDER BY score DESC, created_at ASC
      LIMIT 1`,
    [playerKey],
  );
  const totalRow = await queryOne<{ total: number }>(
    `SELECT CAST(COUNT(DISTINCT player_key) AS INTEGER) AS total
       FROM team_runner_runs
      WHERE score > 0`,
  );

  const top: RunnerRankingEntry[] = topRows.map((row, index) => ({
    rank: index + 1,
    player: formatPlayerName(row.player),
    score: Number(row.score),
    date: row.date,
  }));

  let me: RunnerRankingEntry | null = null;
  if (best) {
    const rankRow = await queryOne<{ rank: number }>(
      `SELECT CAST(COUNT(*) AS INTEGER) + 1 AS rank
         FROM (
           SELECT player_key, score, created_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY player_key
                    ORDER BY score DESC, created_at ASC
                  ) AS rn
             FROM team_runner_runs
            WHERE score > 0
         ) best
        WHERE rn = 1 AND (score > ? OR (score = ? AND created_at < ?))`,
      [best.score, best.score, best.created_at],
    );
    me = {
      rank: Number(rankRow?.rank ?? 1),
      player: formatPlayerName(best.player),
      score: Number(best.score),
      date: best.date,
    };
  }

  return { top, me, total: Number(totalRow?.total ?? 0) };
}
