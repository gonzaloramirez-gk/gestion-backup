import { RunnerApp } from "@/components/feature/team-runner/runner-app";
import { runnerPlayDate, nextRunnerResetISO } from "@/lib/domain/date";
import { getRunnerRanking } from "@/lib/team-runner/ranking";

export const metadata = {
  title: "KelRun (preview)",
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
 * TEMP / DEV: preview sin autenticación para comparar gráficos. No toca
 * intentos ni ranking reales (`preview` desactiva las server actions).
 * Borrar esta ruta junto con la excepción del proxy cuando ya no haga falta.
 */
export default async function KelrunPreviewPage({ searchParams }: Props) {
  const params = await searchParams;
  const player = (params.player ?? "preview").trim().slice(0, 40) || "preview";
  const playerKey = `preview:${player.toLowerCase()}`;
  const playerName = displayName(player);
  const playDate = runnerPlayDate();
  const resetAt = nextRunnerResetISO();
  const ranking = await getRunnerRanking(playerKey);

  return (
    <RunnerApp
      playerKey={playerKey}
      playerName={playerName}
      playDate={playDate}
      resetAt={resetAt}
      backHref="/"
      initialRanking={ranking}
      offsetMain
      preview
    />
  );
}
