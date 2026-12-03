"use server";

/**
 * Acciones de KelRun: intentos server-side + ranking global.
 *
 * La identidad del jugador SIEMPRE se deriva de la sesión (Google o interna),
 * nunca del cliente: así cada cuenta tiene sus propios intentos/resultados y
 * nadie puede jugar con la identidad de otro. Los intentos se reservan en la DB
 * al empezar, así limpiar localStorage no habilita partidas extra.
 */
import { isISODate } from "@/lib/domain/date";
import { getRunnerViewer } from "@/lib/team-runner/identity";
import {
  finishRunnerAttempt,
  getRunnerDayState,
  getRunnerRanking,
  startRunnerAttempt,
  type RunnerDayState,
  type RunnerRanking,
} from "@/lib/team-runner/ranking";

function safeDate(value: string): string {
  return isISODate(value) ? value : new Date().toISOString().slice(0, 10);
}

async function requireViewer() {
  const viewer = await getRunnerViewer();
  if (!viewer) throw new Error("unauthenticated");
  return viewer;
}

export async function getRunnerDayStateAction(input: { playDate: string }): Promise<RunnerDayState> {
  const viewer = await requireViewer();
  return getRunnerDayState(viewer.playerKey, safeDate(input.playDate));
}

export async function startRunnerAttemptAction(input: {
  playDate: string;
  runKey: string;
}): Promise<{ allowed: boolean; used: number }> {
  const viewer = await requireViewer();
  return startRunnerAttempt({
    playerKey: viewer.playerKey,
    player: viewer.playerName,
    playDate: safeDate(input.playDate),
    runKey: input.runKey,
  });
}

export async function finishRunnerAttemptAction(input: {
  playDate: string;
  runKey: string;
  score: number;
}): Promise<RunnerRanking> {
  const viewer = await requireViewer();
  return finishRunnerAttempt({
    playerKey: viewer.playerKey,
    player: viewer.playerName,
    playDate: safeDate(input.playDate),
    runKey: input.runKey,
    score: input.score,
  });
}

export async function getRunnerRankingAction(): Promise<RunnerRanking> {
  const viewer = await requireViewer();
  return getRunnerRanking(viewer.playerKey);
}
