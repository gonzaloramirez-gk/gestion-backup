import { redirect } from "next/navigation";

import { RunnerApp } from "@/components/feature/team-runner/runner-app";
import { getRunnerViewer } from "@/lib/team-runner/identity";
import { runnerPlayDate, nextRunnerResetISO } from "@/lib/domain/date";
import { getRunnerRanking } from "@/lib/team-runner/ranking";

export const metadata = {
  title: "KelRun",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Juego para empleados y staff, dentro del shell de /mis-tareas. */
export default async function MisTareasRunnerPage() {
  const viewer = await getRunnerViewer();
  if (!viewer) redirect("/mis-tareas/login");

  const backHref = viewer.kind === "person" ? "/mis-tareas" : "/";

  const playDate = runnerPlayDate();
  const resetAt = nextRunnerResetISO();
  const ranking = await getRunnerRanking(viewer.playerKey);

  return (
    <RunnerApp
      playerKey={viewer.playerKey}
      playerName={viewer.playerName}
      playDate={playDate}
      resetAt={resetAt}
      backHref={backHref}
      initialRanking={ranking}
      offsetMain={false}
    />
  );
}
