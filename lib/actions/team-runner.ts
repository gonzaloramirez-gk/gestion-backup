"use server";

/**
 * Acciones del ranking local de Team Runner.
 *
 * TEMPORAL: `/runner` no tiene auth en desarrollo y el ranking vive en un JSON
 * local. Antes de producción, mover a DB y derivar el jugador de la sesión
 * (getCurrentUserId / getCurrentPersonId) en vez de confiar en el cliente.
 */
import { isISODate } from "@/lib/domain/date";
import {
  getRunnerRanking,
  submitRunnerScore,
  type RunnerRanking,
} from "@/lib/team-runner/ranking";

export async function submitRunnerScoreAction(input: {
  player: string;
  score: number;
  date: string;
}): Promise<RunnerRanking> {
  const date = isISODate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  return submitRunnerScore({ player: input.player, score: input.score, date });
}

export async function getRunnerRankingAction(input: {
  player: string;
  date: string;
}): Promise<RunnerRanking> {
  const date = isISODate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  return getRunnerRanking(date, input.player);
}
