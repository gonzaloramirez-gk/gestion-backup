"use server";

/**
 * Acciones del ranking global de Team Runner.
 */
import { isISODate } from "@/lib/domain/date";
import {
  getRunnerRanking,
  submitRunnerScore,
  type RunnerRanking,
} from "@/lib/team-runner/ranking";

export async function submitRunnerScoreAction(input: {
  playerKey: string;
  player: string;
  score: number;
  date: string;
  runKey?: string;
}): Promise<RunnerRanking> {
  const date = isISODate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  return submitRunnerScore({
    playerKey: input.playerKey,
    player: input.player,
    score: input.score,
    date,
    runKey: input.runKey,
  });
}

export async function getRunnerRankingAction(input: {
  playerKey: string;
}): Promise<RunnerRanking> {
  return getRunnerRanking(input.playerKey);
}
