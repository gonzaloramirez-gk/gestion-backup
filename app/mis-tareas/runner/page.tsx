import { RunnerApp } from "@/components/feature/team-runner/runner-app";
import { requirePerson } from "@/lib/auth-guard";
import { getPersonById } from "@/lib/db/repos/people-switch";
import { todayISO } from "@/lib/domain/date";
import { getRunnerRanking } from "@/lib/team-runner/ranking";

export const metadata = {
  title: "Team Runner",
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Juego para empleados, dentro del shell de /mis-tareas. */
export default async function MisTareasRunnerPage() {
  const personId = await requirePerson();
  const person = await getPersonById(personId);
  const playerName = person?.displayName ?? "Empleado";
  const playDate = todayISO();
  const ranking = await getRunnerRanking(playDate, playerName);

  return (
    <RunnerApp
      playerKey={`person:${personId}`}
      playerName={playerName}
      playDate={playDate}
      backHref="/mis-tareas"
      initialRanking={ranking}
      offsetMain={false}
    />
  );
}
