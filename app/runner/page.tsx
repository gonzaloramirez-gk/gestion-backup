import { RunnerApp } from "@/components/feature/team-runner/runner-app";
import { runnerPlayDate, nextRunnerResetISO } from "@/lib/domain/date";
import { getRunnerRanking } from "@/lib/team-runner/ranking";

export const metadata = {
  title: "Team Runner",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Props = {
  searchParams: Promise<{ player?: string }>;
};

function displayName(value: string): string {
  return value
    .replace(/[._-]/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * TEMPORAL para desarrollo local: sin auth.
 */
export default async function RunnerPage({ searchParams }: Props) {
  const params = await searchParams;
  const player = (params.player ?? "local").trim().slice(0, 40) || "local";
  const playerName = displayName(player);
  const playDate = runnerPlayDate();
  const resetAt = nextRunnerResetISO();
  const ranking = await getRunnerRanking(`dev:${player.toLowerCase()}`);

  return (
    <RunnerApp
      playerKey={`dev:${player.toLowerCase()}`}
      playerName={playerName}
      playDate={playDate}
      resetAt={resetAt}
      backHref="/"
      initialRanking={ranking}
    />
  );
}
